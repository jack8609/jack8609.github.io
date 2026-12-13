// 以 headless 瀏覽器執行 dev/plate-detect-eval.html，輸出原始結果 JSON（統計用 summarize-detect-eval.mjs）。
// 環境需求同 run-eval.mjs（本機 HTTP 伺服器、PLAYWRIGHT_DIR、Edge）。
//
// 用法：
//   node tools/plate-eval/run-detect-eval.mjs --folder <整張畫面資料夾> --out <輸出.json>
//        [--url http://127.0.0.1:5500] [--query "?threshold=0.1&margins=0.25,0.45,0.25,0.45"]
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const requireFrom = createRequire(join(process.env.PLAYWRIGHT_DIR || process.cwd(), 'package.json'));
const { chromium } = requireFrom('playwright-core');

const args = { url: 'http://127.0.0.1:5500', query: '' };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  if (!argv[i].startsWith('--')) throw new Error(`未知參數：${argv[i]}`);
  args[argv[i].slice(2)] = argv[i + 1];
}
if (!args.folder || !args.out) throw new Error('需要 --folder 與 --out');

const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true
});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${args.url}/dev/plate-detect-eval.html${args.query}`, { waitUntil: 'load' });
  await page.setInputFiles('#folder', args.folder);
  await page.waitForFunction(() => !document.getElementById('run').disabled, null, { timeout: 15000 });
  await page.click('#run');
  await page.waitForFunction(() => !!window.__plateDetectReport, null, { timeout: 30 * 60 * 1000, polling: 1000 });
  const report = await page.evaluate(() => window.__plateDetectReport);
  if (report.error) throw new Error(report.error);
  await writeFile(args.out, JSON.stringify(report));
  console.log(`${report.records.length} 張，${await page.locator('#summary').innerText()}`);
  if (errors.length) console.log(`頁面錯誤：\n${errors.join('\n')}`);
} finally {
  await browser.close();
}
