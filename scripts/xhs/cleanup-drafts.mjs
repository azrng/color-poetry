// 清理草稿箱：仅保留指定时间之后的图文草稿，其余逐个删除（一次性工具）
//   node scripts/xhs/cleanup-drafts.mjs "2026-12-13 22:00:00"
import puppeteer from 'puppeteer-core';
import { resolve } from 'node:path';

const keepSince = process.argv[2] || '2026-12-13 22:00:00';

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
await page.evaluate(() => {
  const t = [...document.querySelectorAll('*')]
    .filter((e) => e.children.length === 0 && /草稿箱/.test(e.textContent) && e.textContent.length < 10).pop();
  t?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
});
await new Promise(r => setTimeout(r, 1500));
// 确保在图文笔记 tab
await page.evaluate(() => {
  const tab = [...document.querySelectorAll('*')]
    .find((e) => e.children.length === 0 && /图文笔记\(\d+\)/.test(e.textContent.trim()));
  tab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
});
await new Promise(r => setTimeout(r, 1000));

let deleted = 0;
for (let round = 0; round < 40; round++) {
  // 找一篇需要删的卡片（保存时间早于阈值，或无标题）
  const target = await page.evaluate((since) => {
    const cards = [...document.querySelectorAll('*')]
      .filter((e) => /保存于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(e.textContent) && e.textContent.length < 200);
    for (const card of cards) {
      const m = card.textContent.match(/保存于 (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
      const stale = !m || m[1] < since || card.textContent.includes('暂无笔记标题');
      if (!stale) continue;
      const del = [...card.querySelectorAll('*')].find((e) => e.textContent.trim() === '删除');
      if (!del) continue;
      const r = del.getBoundingClientRect();
      if (r.width <= 0) continue;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), time: m ? m[1] : '无标题' };
    }
    return null;
  }, keepSince);
  if (!target) break;
  await page.mouse.click(target.x, target.y);
  await new Promise(r => setTimeout(r, 700));
  // 确认弹窗
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('button')]
      .find((b) => /确认删除|确定|删除/.test(b.textContent.trim()) && !b.disabled && b.getBoundingClientRect().width > 0);
    if (btn) btn.click();
  });
  await new Promise(r => setTimeout(r, 1100));
  deleted++;
  console.log(`✓ 已删除一篇（保存于 ${target.time}）`);
}
const remain = await page.evaluate(() => {
  const tab = [...document.querySelectorAll('*')]
    .find((e) => e.children.length === 0 && /图文笔记\(\d+\)/.test(e.textContent.trim()));
  return tab?.textContent.trim() || '未知';
});
console.log(`清理完成：删除 ${deleted} 篇，剩余 ${remain}`);
await browser.close();
