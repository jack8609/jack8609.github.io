// 逐張比較兩份評估結果 JSON（例如舊流程 vs 新流程）。
// 用法：node tools/plate-eval/compare.mjs <before.json> <after.json>
// 每列開頭：++ 由錯變對、-- 由對變錯、空白表示沒變。
import { readFile } from 'node:fs/promises';

const [beforePath, afterPath] = process.argv.slice(2);
if (!beforePath || !afterPath) {
  console.error('用法：node tools/plate-eval/compare.mjs <before.json> <after.json>');
  process.exit(1);
}
const before = JSON.parse(await readFile(beforePath, 'utf8'));
const after = JSON.parse(await readFile(afterPath, 'utf8'));
const afterByFile = new Map(after.results.map((r) => [r.file, r]));

const pad = (text, width) => String(text ?? '').padEnd(width);
let gained = 0, lost = 0;
for (const b of before.results) {
  const a = afterByFile.get(b.file);
  if (!a) continue;
  const okBefore = b.prediction === b.label;
  const okAfter = a.prediction === a.label;
  const flag = okBefore === okAfter ? '  ' : (okAfter ? '++' : '--');
  if (flag === '++') gained++;
  if (flag === '--') lost++;
  const seg = a.charSeg ? `${a.charSeg.count}/${a.charSeg.split}/${a.charSeg.separator}` : '';
  console.log(`${flag} ${pad(b.index, 3)}${pad(b.label, 10)} before=${pad(b.prediction, 12)} after=${pad(a.prediction, 12)} ${pad((a.mode || '').slice(0, 4), 5)} ${seg}`);
}
const fmt = (r) => `${r.summary.exact}/${r.summary.total} (${(r.summary.exactRate * 100).toFixed(1)}%), charAcc ${(r.summary.charAcc * 100).toFixed(1)}%`;
console.log(`\nbefore: ${fmt(before)}\nafter:  ${fmt(after)}\n由錯變對 ${gained} 張，由對變錯 ${lost} 張`);
