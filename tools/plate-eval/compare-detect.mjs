// 比對 Python 對照（detect_reference.py）與瀏覽器版（run-detect-eval.mjs）的偵測框是否一致。
// 用法：node tools/plate-eval/compare-detect.mjs <python.json> <browser.json> [--min-score 0.25]
import { readFile } from 'node:fs/promises';

const [pyPath, brPath, ...rest] = process.argv.slice(2);
const minScore = Number(rest[rest.indexOf('--min-score') + 1] || 0.25);
const py = JSON.parse(await readFile(pyPath, 'utf8'));
const br = JSON.parse(await readFile(brPath, 'utf8'));

const iou = (a, b) => {
  const iw = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const ih = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = iw * ih;
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter);
};

let matched = 0, onlyPy = 0, onlyBr = 0, maxCoord = 0, maxScore = 0, minIou = 1;
const coordDiffs = [];
for (const rec of br.records) {
  const a = (py[rec.file] || []).filter((b) => b[4] >= minScore);
  const b = rec.candidates.filter((c) => c.score >= minScore).map((c) => [...c.box, c.score]);
  const used = new Set();
  for (const pa of a) {
    let best = -1, bestIou = 0.5;
    b.forEach((pb, j) => { if (!used.has(j) && iou(pa, pb) > bestIou) { bestIou = iou(pa, pb); best = j; } });
    if (best < 0) { onlyPy++; continue; }
    used.add(best);
    matched++;
    minIou = Math.min(minIou, bestIou);
    const d = Math.max(...[0, 1, 2, 3].map((k) => Math.abs(pa[k] - b[best][k])));
    coordDiffs.push(d);
    maxCoord = Math.max(maxCoord, d);
    maxScore = Math.max(maxScore, Math.abs(pa[4] - b[best][4]));
  }
  onlyBr += b.length - used.size;
}
coordDiffs.sort((x, y) => x - y);
const median = coordDiffs[Math.floor(coordDiffs.length / 2)] ?? 0;
console.log(`分數 ≥ ${minScore}：配對 ${matched}，只有 Python ${onlyPy}，只有瀏覽器 ${onlyBr}`);
console.log(`座標差（原圖像素）中位數 ${median.toFixed(2)}、最大 ${maxCoord.toFixed(2)}；最小 IoU ${minIou.toFixed(4)}；分數最大差 ${maxScore.toFixed(4)}`);
