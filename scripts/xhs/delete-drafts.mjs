// 删除草稿箱中指定标题的图文草稿（一次性工具）
//   node scripts/xhs/delete-drafts.mjs "标题1" "标题2" ...
import puppeteer from 'puppeteer-core';
import { resolve } from 'node:path';

const titles = process.argv.slice(2);
if (!titles.length) { console.error('用法: node delete-drafts.mjs <标题包含词>...'); process.exit(2); }

const edge = resolve('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
const browser = await puppeteer.launch({
  executablePath: edge,
  headless: 'shell',
  userDataDir: resolve('artifacts/xhs/edge-profile'),
});
const page = await browser.newPage();
await page.setViewport({ width: 1600, height: 900 });
page.setDefaultTimeout(20000);

await page.goto('https://creator.xiaohongshu.com/publish/publish?source=official', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForFunction(() => document.body.innerText.includes('草稿箱'), { timeout: 30000 });
// 打开草稿箱
await page.evaluate(() => {
  const t = [...document.querySelectorAll('*')]
    .filter((e) => e.children.length === 0 && /草稿箱/.test(e.textContent) && e.textContent.length < 10).pop();
  t?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
});
await new Promise(r => setTimeout(r, 1200));

const removed = [], missed = [];
for (const kw of titles) {
  // 从列表顶部开始找（同名多草稿时删第一个，多次循环）
  for (;;) {
    const pos = await page.evaluate((k) => {
      const item = [...document.querySelectorAll('*')]
        .find((e) => e.children.length === 0 && e.textContent.trim().includes(k) && e.textContent.trim().length < 40);
      if (!item) return null;
      const card = item.closest('[class*="item"], [class*="draft"], li') || item.parentElement.parentElement.parentElement;
      const del = [...card.querySelectorAll('*')].find((e) => e.textContent.trim() === '删除' && e.children.length === 0);
      if (!del) return null;
      const r = del.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, kw);
    if (!pos) break;
    await page.mouse.click(pos.x, pos.y);
    await new Promise(r => setTimeout(r, 800));
    // 确认弹窗（如有）
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')]
        .find((b) => /确认|确定|删除/.test(b.textContent.trim()) && !b.disabled);
      if (btn && btn.getBoundingClientRect().width) btn.click();
    });
    await new Promise(r => setTimeout(r, 1200));
  }
  // 验证已消失
  const gone = await page.evaluate((k) => ![...document.querySelectorAll('*')]
    .some((e) => e.children.length === 0 && e.textContent.trim().includes(k) && e.textContent.trim().length < 40), kw);
  (gone ? removed : missed).push(kw);
  console.log(gone ? `✓ 已删除: ${kw}` : `✗ 未删除: ${kw}`);
}
console.log(`完成: 删除 ${removed.length}，未找到 ${missed.length}`);
await browser.close();
process.exit(removed.length === titles.length ? 0 : 1);
