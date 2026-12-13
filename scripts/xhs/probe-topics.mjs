// 探测话题联想：对给定词输入 #词，dump 联想列表前几项（一次性工具）
//   node scripts/xhs/probe-topics.mjs "词1" "词2" ...
import puppeteer from 'puppeteer-core';
import { resolve } from 'node:path';

const words = process.argv.slice(2);
if (!words.length) { console.error('用法: node probe-topics.mjs <词>...'); process.exit(2); }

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
await page.waitForFunction(() => !!document.querySelector('input[type=file]'), { timeout: 30000 });
// 切图文 tab
await page.evaluate(() => {
  const tab = [...document.querySelectorAll('*')]
    .find((e) => e.children.length === 0 && e.textContent.trim() === '上传图文');
  tab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
});
await new Promise(r => setTimeout(r, 1000));
// 传一张图进入编辑器（不入正文，不留草稿）
await page.evaluate(() => { const i = document.querySelector('input[type=file]'); if (i) i.multiple = true; });
const fileInput = await page.$('input[type=file]');
await fileInput.uploadFile(resolve('contents/images/qiubolan/02-01.png'));
await page.waitForSelector('[contenteditable="true"]', { timeout: 120000 });
await new Promise(r => setTimeout(r, 1500));
// 关功能引导
await page.evaluate(() => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '我知道了');
  if (btn) btn.click();
});
await new Promise(r => setTimeout(r, 800));
await page.click('[contenteditable="true"] > p:last-of-type').catch(() => page.click('[contenteditable="true"]'));
await page.keyboard.press('End');

for (const w of words) {
  await page.keyboard.press('Enter');
  await page.keyboard.type(`#${w}`);
  let list = [];
  for (let i = 0; i < 10 && !list.length; i++) {
    await new Promise(r => setTimeout(r, 400));
    list = await page.evaluate(() => [...document.querySelectorAll('#creator-editor-topic-container .item')]
      .slice(0, 6)
      .map((el) => el.querySelector('.name')?.textContent.replace(/^#/, '').trim() || null)
      .filter(Boolean));
  }
  console.log(`「${w}」联想: ${list.length ? list.join(' | ') : '（无联想）'}`);
  await page.keyboard.press('Backspace');
  await page.keyboard.type(' ');
}

await browser.close();
