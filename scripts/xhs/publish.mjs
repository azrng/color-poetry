#!/usr/bin/env node
/**
 * 小红书创作者平台定时发布脚本（E2E）
 *
 * 用法：
 *   node scripts/xhs/publish.mjs scripts/xhs/posts/<slug>.json            # 填写后暂存草稿
 *   node scripts/xhs/publish.mjs scripts/xhs/posts/<slug>.json --publish  # 填写后直接点「定时发布」
 *   node scripts/xhs/publish.mjs <config> --headed                        # 显示浏览器窗口（扫码登录时必须）
 *   node scripts/xhs/publish.mjs <config> --dry-run                       # 只校验配置与图片，不开浏览器
 *   node scripts/xhs/publish.mjs --resume "<标题子串>" --publish          # 恢复草稿箱中已就绪的草稿并定时发布
 *
 * 配置 JSON 字段：
 *   title       标题（≤20 字，超长会被平台拒绝）
 *   body        正文（\n 分段；话题由 tags 字段生成，不要写在正文里）
 *   tags        话题数组（逐个走联想列表精确匹配；无同名话题退为纯文本并告警）
 *   images      图片绝对路径数组（png/jpg/webp，单张 ≤32MB）
 *   schedule    定时时间 "YYYY-MM-DD HH:mm"
 *   collection  合集名（需已在平台创建，如「中国传统颜色」）
 *   original    是否声明原创（true 时走须知勾选 + 声明原创确认弹窗）
 *   aiDeclaration 是否声明「笔记含AI合成内容」
 *   mode        "draft"（暂存）| "publish"（定时发布），--publish 标志覆盖
 *
 * 登录：浏览器 profile 固定在 artifacts/xhs/edge-profile，扫码一次长期复用；
 *       也可用 --cookies <file> 导入 omp saveState 导出的 cookies 数组。
 * 风险：草稿保存在浏览器本地 profile，清除浏览器数据会丢草稿；以成功发布为准。
 */
import puppeteer from 'puppeteer-core';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ART = join(ROOT, 'artifacts/xhs');
const PROFILE = join(ART, 'edge-profile');
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish?source=official';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 参数 ----------
const args = process.argv.slice(2);
const configFile = args.find((a) => !a.startsWith('--'));
if (!configFile) {
  console.error('用法: node scripts/xhs/publish.mjs <config.json> [--publish] [--headed] [--cookies <file>] [--dry-run]');
  process.exit(2);
}
const flag = (name) => args.includes(`--${name}`);
const DRY = flag('dry-run');
const PUBLISH = flag('publish');
const HEADED = flag('headed');
const cookiesFile = (() => {
  const i = args.indexOf('--cookies');
  return i >= 0 ? args[i + 1] : null;
})();
const resumeIdx = args.indexOf('--resume');
const resumeTitle = resumeIdx >= 0 ? args[resumeIdx + 1] : null;

// --resume 模式只需标题子串，config 可省略
const cfg = resumeTitle
  ? { title: resumeTitle }
  : JSON.parse(readFileSync(configFile, 'utf8'));
const isResume = !!resumeTitle;
if (!isResume) {
  for (const key of ['title', 'body', 'tags', 'images', 'schedule']) {
    if (cfg[key] === undefined) { console.error(`配置缺少字段: ${key}`); process.exit(2); }
  }
}
const mode = PUBLISH || cfg.mode === 'publish' ? 'publish' : 'draft';

// ---------- 配置校验 ----------
if (isResume) {
  console.log(`[plan] 恢复草稿（标题含「${resumeTitle}」）→ ${mode === 'publish' ? '定时发布' : '暂存'}`);
  if (DRY) { console.log('[dry-run] 校验通过，未启动浏览器'); process.exit(0); }
} else {
  console.log(`[plan] 标题: ${cfg.title} (${cfg.title.length}/20 字)`);
  console.log(`[plan] 正文: ${cfg.body.length} 字 | 话题: ${cfg.tags.length} 个 | 图片: ${cfg.images.length} 张`);
  console.log(`[plan] 定时: ${cfg.schedule} | 模式: ${mode === 'publish' ? '定时发布' : '暂存草稿'}`);
  if (cfg.title.length > 20) { console.error('✗ 标题超过 20 字，请截断'); process.exit(2); }
  for (const img of cfg.images) {
    if (!existsSync(img)) { console.error(`✗ 图片不存在: ${img}`); process.exit(2); }
  }
  if (DRY) { console.log('[dry-run] 校验通过，未启动浏览器'); process.exit(0); }
}

// ---------- 浏览器 ----------
const edge = EDGE_CANDIDATES.find(existsSync);
if (!edge) { console.error('✗ 未找到 Edge，请确认安装路径'); process.exit(2); }
mkdirSync(PROFILE, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: edge,
  headless: !HEADED,
  userDataDir: PROFILE,
  args: ['--start-maximized'],
  defaultViewport: null,
});
const page = (await browser.pages())[0] || (await browser.newPage());
page.setDefaultTimeout(20000);

try {
  // 导入 cookies（可选，profile 已有登录态时跳过）
  if (cookiesFile) {
    const cookies = JSON.parse(readFileSync(cookiesFile, 'utf8'));
    const list = Array.isArray(cookies) ? cookies : cookies.cookies || [];
    await page.setCookie(...list.filter((c) => c.domain?.includes('xiaohongshu'))
      .map(({ ...c }) => ({ ...c, expires: c.expires && c.expires > 0 ? c.expires : undefined })));
    console.log('[login] 已导入 cookies');
  }

  console.log('[nav] 打开发布页');
  await page.goto(PUBLISH_URL, { waitUntil: 'networkidle2', timeout: 60000 });

  // 登录检测：跳到 /login 则等待人工扫码（最长 5 分钟）
  if (page.url().includes('/login')) {
    console.log('[login] 需要登录：请在浏览器窗口完成扫码/验证码（5 分钟内）…');
    await page.waitForFunction(() => !location.pathname.includes('/login'), { timeout: 300000 });
    console.log('[login] 登录成功');
    await sleep(1000);
    await page.goto(PUBLISH_URL, { waitUntil: 'networkidle2' });
  }

  // ---------- 恢复草稿模式 ----------
  if (isResume) {
    console.log(`[resume] 打开草稿箱找「${resumeTitle}」`);
    await page.evaluate(() => {
      const t = [...document.querySelectorAll('*')]
        .filter((e) => e.children.length === 0 && /草稿箱/.test(e.textContent) && e.textContent.length < 10).pop();
      t?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await sleep(900);
    const editPos = await page.evaluate((kw) => {
      const item = [...document.querySelectorAll('*')]
        .find((e) => e.children.length === 0 && e.textContent.trim().includes(kw) && e.textContent.trim().length < 40);
      if (!item) return null;
      const card = item.closest('[class*="draft"], [class*="item"], li') || item.parentElement.parentElement;
      const edit = [...card.querySelectorAll('*')].find((e) => e.textContent.trim() === '编辑');
      if (!edit) return null;
      const r = edit.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, resumeTitle);
    if (!editPos) throw new Error(`草稿箱未找到标题含「${resumeTitle}」的草稿`);
    await page.mouse.click(editPos.x, editPos.y);
    await page.waitForSelector('[contenteditable="true"]', { timeout: 60000 });
    await sleep(1500);
    console.log('[resume] 草稿已恢复，设置完整（发布前请人工在窗口内核对）');
  }

  if (!isResume) {
    await page.waitForFunction(() => !!document.querySelector('input[type=file]'), { timeout: 30000 });
  } else {
    // resume：等草稿箱入口出现
    await page.waitForFunction(() => document.body.innerText.includes('草稿箱'), { timeout: 30000 });
  }

  // ---------- 上传图片 / 填写（resume 模式跳过） ----------
  if (!isResume) {
  console.log(`[upload] 上传 ${cfg.images.length} 张图片`);
  await page.evaluate(() => { const i = document.querySelector('input[type=file]'); if (i) i.multiple = true; });
  const fileInput = await page.$('input[type=file]');
  await fileInput.uploadFile(...cfg.images.map((p) => resolve(p)));
  // 等编辑器出现（图片处理完成）
  await page.waitForSelector('[contenteditable="true"]', { timeout: 120000 });
  await sleep(1000);
  // 关闭图片编辑 AI 功能引导（如出现）
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '我知道了');
    if (btn) btn.click();
  });
  await sleep(500);

  // ---------- 标题 ----------
  console.log('[fill] 标题');
  await page.click('input[placeholder*="标题"]');
  await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
  await page.keyboard.type(cfg.title, { delay: 10 });

  // ---------- 正文 ----------
  console.log('[fill] 正文');
  await page.click('[contenteditable="true"]');
  await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
  await page.keyboard.type(cfg.body, { delay: 5 }); // \n 由编辑器转为新段落

  // ---------- 话题（独立成行） ----------
  console.log('[topics] 逐个关联话题');
  await page.click('[contenteditable="true"] > p:last-of-type');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter'); // 话题另起一段
  await sleep(300);
  const topicOk = [], topicFallback = [];
  for (const tag of cfg.tags) {
    const name = tag.replace(/^#/, '');
    const before = await page.evaluate(() => document.querySelectorAll('[contenteditable="true"] a[data-topic]').length);
    await page.keyboard.type('#');
    await page.waitForSelector('#creator-editor-topic-container .item', { timeout: 5000 }).catch(() => {});
    await page.keyboard.type(name);
    await sleep(600);
    const hit = await page.evaluate((t) => {
      const items = [...document.querySelectorAll('#creator-editor-topic-container .item')];
      const it = items.find((el) => {
        const n = el.querySelector('.name');
        return n && n.textContent.replace(/^#/, '').trim() === t;
      });
      if (!it) return null;
      const r = it.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, name);
    if (!hit) {
      await page.keyboard.type(' ');
      topicFallback.push(name);
      console.warn(`  ⚠ ${name}: 联想无同名话题，已退为纯文本`);
      continue;
    }
    await page.mouse.click(hit.x, hit.y);
    await page.waitForFunction(
      (exp) => document.querySelectorAll('[contenteditable="true"] a[data-topic]').length === exp,
      { timeout: 4000 }, before + 1,
    ).catch(() => {});
    topicOk.push(name);
    await sleep(300);
  }
  console.log(`[topics] 关联 ${topicOk.length}/${cfg.tags.length}${topicFallback.length ? `，纯文本回退: ${topicFallback.join(',')}` : ''}`);
  } // end !isResume

  // ---------- 内容设置区 ----------
  const scrollToSetting = async (leafText) => {
    await page.evaluate((t) => {
      const node = [...document.querySelectorAll('*')]
        .filter((e) => e.children.length === 0 && e.textContent.trim() === t).pop();
      node?.scrollIntoView({ block: 'center' });
    }, leafText);
    await sleep(700);
  };
  const clickOptionByText = async (text) => {
    const pos = await page.evaluate((t) => {
      const it = [...document.querySelectorAll('*')]
        .filter((e) => e.children.length === 0 && e.textContent.trim() === t).pop();
      if (!it) return null;
      const r = it.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, text);
    if (!pos) throw new Error(`未找到选项: ${text}`);
    await page.mouse.click(pos.x, pos.y);
  };

  if (cfg.collection) {
    console.log(`[setting] 加入合集: ${cfg.collection}`);
    await scrollToSetting('选择合集');
    await page.evaluate(() => {
      const t = [...document.querySelectorAll('*')]
        .filter((e) => e.children.length === 0 && e.textContent.trim() === '选择合集').pop();
      const r = t.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }).then(async (pos) => { if (pos) await page.mouse.click(pos.x, pos.y); else throw new Error('未找到选择合集入口'); });
    await sleep(900);
    await clickOptionByText(cfg.collection);
    await sleep(800);
  }

  if (cfg.original) {
    console.log('[setting] 原创声明');
    await scrollToSetting('原创声明');
    await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.custom-switch-card, [class*="switch-card"]')];
      const card = cards.find((el) => el.textContent.includes('原创声明'));
      if (!card) throw new Error('未找到原创声明卡片');
      const sw = card.querySelector('.d-switch') || card;
      const input = sw.querySelector?.('input[type="checkbox"]');
      if (input?.checked) return 'already';
      sw.click();
      return 'clicked';
    }).then(async (r) => {
      if (r === 'already') { console.log('  已开启，跳过'); return; }
      await sleep(1200);
      // 确认弹窗：勾选须知 → 点「声明原创」
      await page.evaluate(() => {
        const cb = document.querySelector('.d-checkbox, [class*="checkbox"]');
        cb?.click();
      });
      await sleep(700);
      const st = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '声明原创');
        return btn ? !btn.disabled : false;
      });
      if (!st) throw new Error('声明原创按钮仍禁用（须知未勾选？）');
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '声明原创');
        btn.click();
      });
      await sleep(1000);
    });
  }

  if (cfg.aiDeclaration) {
    console.log('[setting] 内容类型声明: 笔记含AI合成内容');
    await scrollToSetting('添加内容类型声明');
    await page.evaluate(() => {
      const t = [...document.querySelectorAll('*')]
        .filter((e) => e.children.length === 0 && e.textContent.trim() === '添加内容类型声明').pop();
      const r = t.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }).then(async (pos) => { if (pos) await page.mouse.click(pos.x, pos.y); else throw new Error('未找到内容类型声明控件'); });
    await sleep(900);
    await clickOptionByText('笔记含AI合成内容');
    await sleep(800);
  }

  // ---------- 定时（resume 模式沿用草稿中的设置，仅核验） ----------
  if (!isResume) console.log(`[schedule] 定时 ${cfg.schedule}`);
  await scrollToSetting('定时发布');
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll('div')]
      .filter((e) => e.children.length && e.textContent.trim().startsWith('定时发布') && e.textContent.length < 30);
    const row = rows[rows.length - 1];
    const sw = row?.querySelector('.d-switch, [class*="switch"]');
    const input = row?.querySelector('input[type="checkbox"]');
    if (input?.checked) return 'already';
    (sw || row)?.click();
    return 'clicked';
  }).then(async (r) => {
    if (r !== 'already') await sleep(1100);
  });
  // 时间框：值形如 2026-xx 的 d-text（避开同类的标题框），Ctrl+A 全选重输
  const timeBox = await page.evaluate(() => {
    const inp = [...document.querySelectorAll('input.d-text')].find((i) => /^2026-/.test(i.value));
    if (!inp) return null;
    const r = inp.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), value: inp.value };
  });
  if (!timeBox) throw new Error('未找到定时时间输入框（定时开关未生效？）');
  if (!isResume) {
    await page.mouse.click(timeBox.x, timeBox.y);
    await sleep(400);
    await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
    await page.keyboard.type(cfg.schedule);
    await page.keyboard.press('Enter');
    await sleep(700);
  }
  await page.keyboard.press('Escape'); // 关日历面板
  await page.mouse.click(400, 200); // 兜底：点空白关面板
  await sleep(500);
  const timeNow = await page.evaluate(() =>
    [...document.querySelectorAll('input.d-text')].find((i) => /^2026-/.test(i.value))?.value);
  if (!isResume && timeNow !== cfg.schedule) throw new Error(`定时未生效: 期望 ${cfg.schedule}，实际 ${timeNow}`);
  console.log(`[schedule] 定时时间: ${timeNow}${isResume ? '（草稿原设置）' : ' 已确认'}`);
  if (isResume && !PUBLISH) throw new Error('resume 模式必须搭配 --publish（草稿已就绪，无暂存必要）');

  // ---------- 收尾 ----------
  if (mode === 'publish') {
    console.log('[publish] 点击「定时发布」');
    const btn = await page.waitForFunction(() => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '定时发布' && !x.disabled);
      return b || null;
    }, { timeout: 15000 });
    await btn.evaluate((b) => b.click());
    await sleep(3000);
    console.log('✅ 已提交定时发布');
  } else {
    console.log('[draft] 暂存离开');
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '暂存离开');
      btn?.click();
    });
    await sleep(2500);
    console.log('✅ 已保存为草稿（注意：草稿存浏览器本地，请及时发布）');
  }
  // 登录态备份：每次成功操作后导出 cookies
  const cookies = await page.cookies();
  writeFileSync(join(ART, 'login-state.json'), JSON.stringify(cookies));
} catch (err) {
  console.error('✗ 失败:', err.message);
  await page.screenshot({ path: join(ART, `error-${Date.now()}.png`), fullPage: false });
  console.error(`  已截图: artifacts/xhs/（见最新 error-*.png）`);
  process.exitCode = 1;
} finally {
  await browser.close();
}
