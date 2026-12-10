// 以 headless 瀏覽器執行 dev/plate-eval.html 的批次評估，輸出結果 JSON（可選：失敗樣本的流程截圖）。
//
// 需求：本機 HTTP 伺服器（例如在 repo 根目錄執行 `python -m http.server 5500 --bind 127.0.0.1`）、
//       playwright-core（不在本 repo 的相依套件中：裝在 repo 以外的資料夾，例如
//         `npm i playwright-core --prefix <資料夾>`，再以環境變數 PLAYWRIGHT_DIR=<資料夾> 指向它）、
//       Chromium 系瀏覽器（預設使用 Windows 的 Edge，可用環境變數 BROWSER_PATH 指定）。
//
// 用法：
//   node tools/plate-eval/run-eval.mjs --folder <樣本資料夾> --out <輸出.json>
//        [--url http://127.0.0.1:5500] [--query "?charseg=0"] [--shots <截圖前綴>] [--only-wrong]
//
// --query 會原樣附加到評估頁網址，例如 "?charseg=0"（舊流程）或 "?conf.charTargetHeight=32"。
// --shots 會把每張（加上 --only-wrong 則只有錯誤的）展開後的處理流程截圖存成 <前綴>-<序號>.png。
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// ES module 不會參考 NODE_PATH，因此由 PLAYWRIGHT_DIR 指定 playwright-core 的安裝位置
const requireFrom = createRequire(join(process.env.PLAYWRIGHT_DIR || process.cwd(), 'package.json'));
const { chromium } = requireFrom('playwright-core');

function parseArgs(argv) {
  const args = { url: 'http://127.0.0.1:5500', query: '' };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--only-wrong') { args.onlyWrong = true; continue; }
    if (!key.startsWith('--')) throw new Error(`未知參數：${key}`);
    args[key.slice(2)] = argv[++i];
  }
  if (!args.folder || !args.out) {
    throw new Error('需要 --folder 與 --out，用法見檔案開頭說明');
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true
});
try {
  const page = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${args.url}/dev/plate-eval.html${args.query}`, { waitUntil: 'load' });
  await page.setInputFiles('#folder', args.folder);
  await page.waitForFunction(() => !document.getElementById('run').disabled, null, { timeout: 15000 });
  await page.click('#run');
  await page.waitForFunction(() => !!window.__plateEvalReport || /未知的設定|尚未載入/.test(document.getElementById('status').innerText),
    null, { timeout: 20 * 60 * 1000, polling: 1000 });
  const report = await page.evaluate(() => window.__plateEvalReport);
  if (!report) throw new Error(await page.locator('#status').innerText());
  await writeFile(args.out, JSON.stringify(report, null, 2));
  const s = report.summary;
  console.log(`exact ${s.exact}/${s.total} (${(s.exactRate * 100).toFixed(1)}%), charAcc ${(s.charAcc * 100).toFixed(1)}%, avg ${s.avgMs}ms`);

  if (args.shots) {
    if (args.onlyWrong) await page.check('input[name="filter"][value="wrong"]');
    const rows = page.locator('#results tbody tr.result-row:not([hidden])');
    const n = await rows.count();
    for (let i = 0; i < n; i++) {
      const row = rows.nth(i);
      const index = (await row.locator('td').first().innerText()).trim();
      await row.click();
      const detail = row.locator('xpath=following-sibling::tr[1]');
      await detail.scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      const r1 = await row.boundingBox();
      const r2 = await detail.boundingBox();
      await page.screenshot({
        path: `${args.shots}-${index.padStart(2, '0')}.png`,
        clip: { x: r1.x, y: r1.y, width: r1.width, height: r2.y + r2.height - r1.y }
      });
    }
    console.log(`截圖 ${n} 張`);
  }
  if (errors.length) console.log(`頁面錯誤：\n${errors.join('\n')}`);
} finally {
  await browser.close();
}
