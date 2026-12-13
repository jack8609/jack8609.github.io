// 統計 run-detect-eval.mjs 的結果：目標車牌是否在候選中、每張候選數、手動框留白分布、
// 「點選正確候選＋留白裁切＋辨識」與「手動框＋辨識」的整串正確數。只印統計，不印車牌。
// 用法：node tools/plate-eval/summarize-detect-eval.mjs <browser.json> [--thresholds 0.1,0.25,0.3,0.5] [--score 0.1]
import { readFile } from 'node:fs/promises';

const [path, ...rest] = process.argv.slice(2);
const thresholds = (rest[rest.indexOf('--thresholds') + 1] || '0.1,0.25,0.3,0.4,0.5').split(',').map(Number);
const scoreMin = Number(rest[rest.indexOf('--score') + 1] || 0.1);
const report = JSON.parse(await readFile(path, 'utf8'));
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// 使用者會點的候選：與手動框重疊最多的框，且框有一半以上面積落在手動框內
function targetOf(rec, minScore) {
  const { x, y, w, h } = rec.crop;
  let best = null, bestInter = 0;
  for (const c of rec.candidates) {
    if (c.score < minScore) continue;
    const [x1, y1, x2, y2] = c.box;
    const iw = Math.max(0, Math.min(x2, x + w) - Math.max(x1, x));
    const ih = Math.max(0, Math.min(y2, y + h) - Math.max(y1, y));
    const inter = iw * ih;
    if (inter / ((x2 - x1) * (y2 - y1)) >= 0.5 && inter > bestInter) { best = c; bestInter = inter; }
  }
  return best;
}

const n = report.records.length;
const quantile = (arr, q) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

console.log(`畫面 ${n} 張\n`);
console.log('門檻 | 目標在候選中 | 每張候選（平均/最多） | 非目標候選總數 | 沒有任何候選的畫面');
for (const t of thresholds) {
  let hit = 0, total = 0, maxC = 0, empty = 0;
  for (const r of report.records) {
    const cands = r.candidates.filter((c) => c.score >= t);
    total += cands.length;
    maxC = Math.max(maxC, cands.length);
    if (!cands.length) empty++;
    if (targetOf(r, t)) hit++;
  }
  const others = total - hit;
  console.log(`${t} | ${hit}/${n} | ${(total / n).toFixed(2)} / ${maxC} | ${others} | ${empty}`);
}

// 手動框相對偵測框的四邊留白（框寬高的倍數）
const m = { left: [], top: [], right: [], bottom: [] };
for (const r of report.records) {
  const c = targetOf(r, scoreMin);
  if (!c) continue;
  const [x1, y1, x2, y2] = c.box;
  const bw = x2 - x1, bh = y2 - y1;
  m.left.push((x1 - r.crop.x) / bw);
  m.top.push((y1 - r.crop.y) / bh);
  m.right.push((r.crop.x + r.crop.w - x2) / bw);
  m.bottom.push((r.crop.y + r.crop.h - y2) / bh);
}
console.log('\n手動框留白（框寬高的倍數）：25% / 中位數 / 75%');
for (const k of Object.keys(m)) {
  console.log(`  ${k.padEnd(6)} ${quantile(m[k], 0.25).toFixed(2)} / ${quantile(m[k], 0.5).toFixed(2)} / ${quantile(m[k], 0.75).toFixed(2)}`);
}
const boxH = report.records.map((r) => targetOf(r, scoreMin)).filter(Boolean).map((c) => c.box[3] - c.box[1]);
console.log(`目標框高（px）：最小 ${Math.min(...boxH).toFixed(0)}、中位數 ${quantile(boxH, 0.5).toFixed(0)}、最大 ${Math.max(...boxH).toFixed(0)}`);

// 整串正確數：目標不在候選中算錯（使用者只能改用手動框）
const manualOk = report.records.filter((r) => norm(r.manual.text) === norm(r.label)).length;
console.log(`\n整串正確（分數 ≥ ${scoreMin} 的候選）\n  手動框＋辨識：${manualOk}/${n}`);
for (const key of report.margins) {
  let ok = 0, both = 0, onlyAuto = 0, onlyManual = 0;
  for (const r of report.records) {
    const c = targetOf(r, scoreMin);
    const a = !!c && norm(c.reads[key]?.text) === norm(r.label);
    const b = norm(r.manual.text) === norm(r.label);
    ok += a; both += a && b; onlyAuto += a && !b; onlyManual += !a && b;
  }
  console.log(`  偵測框＋留白 ${key.padEnd(20)}：${ok}/${n}（兩者皆對 ${both}、只有自動對 ${onlyAuto}、只有手動對 ${onlyManual}）`);
}
