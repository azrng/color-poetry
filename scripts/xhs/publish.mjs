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
    // 草稿箱列表异步加载：确保在图文笔记 tab，并轮询等待卡片出现
    for (let i = 0; i < 8; i++) {
      await sleep(800);
      const found = await page.evaluate((kw) => [...document.querySelectorAll('*')]
        .some((e) => e.textContent.includes(kw) && e.textContent.trim().length < 60), resumeTitle);
      if (found) break;
      // 尝试点「图文笔记」tab（面板默认可能停在视频 tab）
      await page.evaluate(() => {
        const tab = [...document.querySelectorAll('*')]
          .find((e) => e.children.length === 0 && /图文笔记\(\d+\)/.test(e.textContent.trim()));
        tab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    }
    const editPos = await page.evaluate((kw) => {
      // 标题节点可能是嵌套 span 非叶子：取含关键词的最短文本元素，向上找卡片行内的「编辑」
      const item = [...document.querySelectorAll('*')]
        .filter((e) => e.textContent.includes(kw) && e.textContent.trim().length < 60)
        .sort((a, b) => a.textContent.length - b.textContent.length)[0];
      if (!item) return null;
      let card = item;
      for (let i = 0; i < 6 && card; i++) {
        const edit = [...card.querySelectorAll('*')].find((e) => e.textContent.trim() === '编辑');
        if (edit) {
          const r = edit.getBoundingClientRect();
          if (r.width > 0) return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        }
        card = card.parentElement;
      }
      return null;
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
  // 发布页默认停在「上传视频」tab：必须先切到「上传图文」，否则图片会传进视频通道
  const switched = await page.evaluate(() => {
    const tab = [...document.querySelectorAll('*')]
      .find((e) => e.children.length === 0 && e.textContent.trim() === '上传图文');
    if (!tab) return false;
    tab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return true;
  });
  if (!switched) throw new Error('未找到「上传图文」tab');
  await sleep(1000);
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
  console.log('[topics] 逐个关联话题（每话题独立成段，#词一次输入触发联想）');
  await page.click('[contenteditable="true"] > p:last-of-type');
  await page.keyboard.press('End');
  const topicOk = [], topicFallback = [];
  for (const tag of cfg.tags) {
    const name = tag.replace(/^#/, '');
    const before = await page.evaluate(() => document.querySelectorAll('[contenteditable="true"] a[data-topic]').length);
    const findTopicHit = (t) => page.evaluate((tt) => {
      const items = [...document.querySelectorAll('#creator-editor-topic-container .item')];
      const it = items.find((el) => {
        const n = el.querySelector('.name');
        return n && n.textContent.replace(/^#/, '').trim() === tt;
      });
      if (!it) return null;
      const r = it.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, t);
    // 每个话题独立成段：Enter 新段 → #词 一次性输入（实测联想触发最稳的模式）
    await page.keyboard.press('Enter');
    await sleep(250);
    await page.keyboard.type(`#${name}`);
    let hit = null;
    for (let i = 0; i < 8 && !hit; i++) { await sleep(400); hit = await findTopicHit(name); }
    if (!hit) {
      // 重试：Backspace 清掉 #词，慢速逐字重输（联想按前缀逐步刷新）
      for (let k = 0; k < name.length + 1; k++) await page.keyboard.press('Backspace');
      await sleep(300);
      await page.keyboard.type('#', { delay: 120 });
      for (const ch of name) { await page.keyboard.type(ch, { delay: 120 }); await sleep(150); hit = await findTopicHit(name); if (hit) break; }
      for (let i = 0; i < 4 && !hit; i++) { await sleep(400); hit = await findTopicHit(name); }
    }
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
      // 精确匹配优先，找不到退 includes 匹配（取文本最短的命中，避开父容器）
      let nodes = [...document.querySelectorAll('*')]
        .filter((e) => e.children.length === 0 && e.textContent.trim() === t);
      if (!nodes.length) {
        nodes = [...document.querySelectorAll('*')]
          .filter((e) => e.children.length === 0 && e.textContent.includes(t))
          .sort((x, y) => x.textContent.length - y.textContent.length);
      }
      nodes[0]?.scrollIntoView({ block: 'center' });
    }, leafText);
    await sleep(700);
  };
  // 按文本定位控件中心：anchor 精确→includes；innerText 在 anchor 所在行容器内模糊查找（最深叶子优先）
  const findControlPos = async (anchorText, innerText) => {
    const pos = await page.evaluate(({ a, inner }) => {
      const hit = (t, mode) => {
        let ns = [...document.querySelectorAll('*')]
          .filter((e) => e.children.length === 0 && (mode === 'exact' ? e.textContent.trim() === t : e.textContent.includes(t)));
        if (mode !== 'exact') ns = ns.sort((x, y) => x.textContent.length - y.textContent.length);
        return ns[ns.length - 1] || null;
      };
      const anchor = hit(a, 'exact') || hit(a, 'includes');
      if (!anchor) return null;
      const center = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; };
      if (inner) {
        let row = anchor.parentElement;
        for (let i = 0; i < 4 && row; i++) {
          const cands = [...row.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.textContent.includes(inner));
          if (cands.length) { const r = cands[cands.length - 1].getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; }
          row = row.parentElement;
        }
        const r = anchor.parentElement?.getBoundingClientRect();
        return r ? { x: Math.round(r.x + r.width * 0.7), y: Math.round(r.y + r.height / 2) } : null;
      }
      return center(anchor);
    }, { a: anchorText, inner: innerText });
    if (!pos) throw new Error(`未找到控件: ${anchorText}${innerText ? '（行内 ' + innerText + '）' : ''}`);
    return pos;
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
    await scrollToSetting('加入合集');
    const pos = await findControlPos('加入合集', '选择合集');
    await page.mouse.click(pos.x, pos.y);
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
    await scrollToSetting('内容类型声明');
    const pos = await findControlPos('内容类型声明');
    await page.mouse.click(pos.x, pos.y);
    await sleep(900);
    await clickOptionByText('笔记含AI合成内容');
    await sleep(800);
  }

  // ---------- 定时（resume 模式沿用草稿中的设置，仅核验） ----------
  if (!isResume) console.log(`[schedule] 定时 ${cfg.schedule}`);
  await scrollToSetting('定时发布');
  // 自定义 switch 对 DOM click() 无响应，必须真实鼠标点击开关图形
  // 结构：叶子文本「定时发布」→ 向上找行容器 → 容器内开关图形（或 checkbox）取中心
  const swPos = await page.evaluate(() => {
    const leaf = [...document.querySelectorAll('*')]
      .filter((e) => e.children.length === 0 && e.textContent.trim() === '定时发布').pop();
    if (!leaf) return null;
    let row = leaf.parentElement;
    for (let i = 0; i < 4 && row; i++) {
      const input = row.querySelector('input[type="checkbox"]');
      if (input?.checked) return 'already';
      const sw = [...row.querySelectorAll('*')]
        .filter((e) => /switch/i.test(e.className?.toString?.() || ''))
        .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
        .pop();
      if (sw) {
        const r = sw.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      }
      row = row.parentElement;
    }
    // 兜底：行容器右缘中点
    let p = leaf.parentElement;
    for (let i = 0; i < 3 && p; i++) p = p.parentElement;
    const r = p?.getBoundingClientRect();
    return r ? { x: Math.round(r.x + r.width - 40), y: Math.round(r.y + r.height / 2) } : null;
  });
  if (swPos === 'already') {
    console.log('[schedule] 定时开关已开启');
  } else {
    if (!swPos) throw new Error('未找到定时发布开关');
    await page.mouse.click(swPos.x, swPos.y);
    await sleep(1400);
    // 兜底：仍无时间框则对行右侧再点一次
    const hasBox = await page.evaluate(() => [...document.querySelectorAll('input.d-text')].some((i) => /^2026-/.test(i.value)));
    if (!hasBox) { await page.mouse.click(swPos.x + 18, swPos.y); await sleep(1400); }
  }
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
  await sleep(300);
  // 日历面板位置不固定：动态取面板 rect，点其外侧关闭（固定坐标可能落回面板内）
  const panelEdge = await page.evaluate(() => {
    const p = [...document.querySelectorAll('*')]
      .find((e) => typeof e.className === 'string' && /date-panel|date-picker|panel-date/i.test(e.className) && e.getBoundingClientRect().height > 80);
    if (!p) return null;
    const r = p.getBoundingClientRect();
    const y = Math.round(r.y + r.height / 2);
    const rightX = Math.round(r.x + r.width + 60);
    return rightX < 1500 ? { x: rightX, y } : { x: Math.round(r.x - 60), y };
  });
  if (panelEdge) await page.mouse.click(panelEdge.x, panelEdge.y);
  await sleep(500);
  const timeNow = await page.evaluate(() =>
    [...document.querySelectorAll('input.d-text')].find((i) => /^2026-/.test(i.value))?.value);
  if (!isResume && timeNow !== cfg.schedule) throw new Error(`定时未生效: 期望 ${cfg.schedule}，实际 ${timeNow}`);
  console.log(`[schedule] 定时时间: ${timeNow}${isResume ? '（草稿原设置）' : ' 已确认'}`);
  if (isResume && !PUBLISH) throw new Error('resume 模式必须搭配 --publish（草稿已就绪，无暂存必要）');

  // ---------- 收尾 ----------
  if (mode === 'publish') {
    console.log('[publish] 点击「定时发布」');
    // 先把各滚动容器推到底部，确保底部操作区按钮进入视口
    await page.evaluate(() => {
      window.scrollTo(0, 999999);
      document.querySelectorAll('div').forEach((d) => { if (d.scrollHeight > d.clientHeight + 200) d.scrollTop = d.scrollHeight; });
    });
    await sleep(600);
    // 主按钮可能非 <button> 标签：按文本叶子定位，真实鼠标点击
    // 底部按钮文本可能含 &nbsp; 不可见字符，精确匹配全部落空（只剩设置区行标签被误选）
    // → 借同一底栏且可精确匹配的「暂存离开」按钮为锚点，从底栏内以 nbsp 归一化匹配找按钮
    await page.waitForFunction(() => [...document.querySelectorAll('button')]
      .some((b) => b.textContent.trim() === '暂存离开'), { timeout: 15000 }).catch(() => {});
    const pos = await page.evaluate(() => {
      const save = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '暂存离开');
      if (!save) return null;
      let bar = save.parentElement;
      for (let i = 0; i < 5 && bar; i++) {
        const cands = [...bar.querySelectorAll('*')]
          .filter((e) => e.textContent.replace(/\u00A0/g, ' ').trim() === '定时发布')
          .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        if (cands.length) {
          const el = cands[cands.length - 1];
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        }
        bar = bar.parentElement;
      }
      return null;
    });
    if (!pos) throw new Error('未找到「定时发布」按钮（底栏锚点定位失败）');
    const vpH = await page.evaluate(() => window.innerHeight);
    if (pos.y > vpH - 10 || pos.y < 100) throw new Error(`「定时发布」按钮不在视口内（y=${pos.y}，视口高 ${vpH}）`);
    // 命中检测：坐标处实际接收点击的元素若非按钮本体，说明有遮罩/浮层拦截
    const hitTest = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      let n = el, chain = [];
      for (let i = 0; i < 4 && n; i++) { chain.push(`${n.tagName}.${(n.className?.toString?.() || '').slice(0, 30)}`); n = n.parentElement; }
      return { hit: `${el.tagName}.${(el.className?.toString?.() || '').slice(0, 40)}`, text: el.textContent.trim().slice(0, 16), chain };
    }, pos);
    console.log('[hit-test]', JSON.stringify(hitTest));
    if (hitTest && !hitTest.text.includes('定时发布')) {
      throw new Error(`点击被拦截：坐标处元素为 ${hitTest.hit}（text=${hitTest.text}），链路 ${JSON.stringify(hitTest.chain)}`);
    }
    await page.mouse.click(pos.x, pos.y);
    // 等待平台真实反馈：URL 离开发布页=成功；留在原地需检查 toast/弹窗
    await sleep(6000);
    const after = await page.evaluate(() => ({
      url: location.href,
      toast: (document.body.innerText.match(/发布成功|提交成功|定时发布成功|发布失败|失败|错误|异常|频繁|超限|达到上限|请先[^。]{0,20}/g) || []).slice(0, 6),
      hasDialog: !!document.querySelector('[class*="modal"], [class*="dialog"], [class*="confirm"]'),
    }));
    await page.screenshot({ path: join(ART, `after-publish-${Date.now()}.png`) });
    console.log('[after-click]', JSON.stringify(after));
    if (after.url.includes('publish/publish')) {
      throw new Error(`提交未生效（仍在发布页）：toast=${JSON.stringify(after.toast)} dialog=${after.hasDialog}，截图见 artifacts/xhs/`);
    }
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
  // --headed 时断开连接但保留浏览器窗口（供人工接管核对）
  if (HEADED) { await browser.disconnect(); console.log('[headed] 浏览器窗口已保留，可直接人工操作'); }
  else await browser.close();
}
