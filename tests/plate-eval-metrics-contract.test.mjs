import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../dev/plate-eval-metrics.js', import.meta.url), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const {
  parseLabelFromFileName,
  normalizePrediction,
  levenshtein,
  charAccuracy,
  widthBucket,
  substitutionPairs,
  summarize
} = await import(moduleUrl);

// ---- 檔名 → 車牌號碼 -----------------------------------------------------------
assert.equal(parseLabelFromFileName('BSW-3605_20261210-224502_01.png'), 'BSW-3605');
assert.equal(parseLabelFromFileName('523-pxw.png'), '523-PXW');
assert.equal(parseLabelFromFileName('bxh-6375.jfif'), 'BXH-6375');
assert.equal(parseLabelFromFileName('BKV_2150_1.jpg'), 'BKV-2150');
assert.equal(parseLabelFromFileName('ABCD-1234.png'), 'ABCD-1234');
assert.equal(parseLabelFromFileName('report_20260817004807_1.jpg'), null, 'group longer than 4 is not a plate');
assert.equal(parseLabelFromFileName('manifest.jsonl'), null);
assert.equal(parseLabelFromFileName(''), null);

// ---- 辨識結果正規化 -------------------------------------------------------------
assert.equal(normalizePrediction({ left: 'bsw', right: '3605' }), 'BSW-3605');
assert.equal(normalizePrediction({ left: 'B SW\n', right: '36.05' }), 'BSW-3605');
assert.equal(normalizePrediction({ left: 'BSW', right: '' }), 'BSW-');
assert.equal(normalizePrediction({ left: '', right: '' }), '');
assert.equal(normalizePrediction(null), '');

// ---- 編輯距離與字元正確率 -------------------------------------------------------
assert.equal(levenshtein('', ''), 0);
assert.equal(levenshtein('ABC', 'ABC'), 0);
assert.equal(levenshtein('ABC', 'ABD'), 1);
assert.equal(levenshtein('ABC', 'AC'), 1);
assert.equal(levenshtein('', 'ABC'), 3);
assert.equal(charAccuracy('BSW-3605', 'BSW-3605'), 1);
assert.ok(Math.abs(charAccuracy('BSW-3605', 'BSW-3685') - 6 / 7) < 1e-12);
assert.equal(charAccuracy('BSW-3605', ''), 0);
assert.equal(charAccuracy('BSW-3605', 'XXXXXXXXXXXXXXXXXXXX'), 0, 'never negative');

// ---- 裁切寬度分組 ---------------------------------------------------------------
assert.equal(widthBucket(81), '<100');
assert.equal(widthBucket(100), '100-149');
assert.equal(widthBucket(199), '150-199');
assert.equal(widthBucket(200), '>=200');

// ---- 錯字配對 -------------------------------------------------------------------
assert.deepEqual(substitutionPairs('KAB-8152', 'KA8-8152'), [['B', '8']]);
assert.deepEqual(substitutionPairs('KAB-8152', 'KAB8152'), [], 'hyphen ignored, no difference');
assert.deepEqual(substitutionPairs('KAB-8152', 'KAB-815'), [], 'length mismatch cannot be aligned');

// ---- 彙總 ---------------------------------------------------------------------
const summary = summarize([
  { label: 'KAB-8152', prediction: 'KAB-8152', width: 220, mode: 'C', usedFallback: false, ms: 100 },
  { label: 'KAB-8152', prediction: 'KA8-8152', width: 120, mode: 'C', usedFallback: false, ms: 200 },
  { label: 'BSW-3605', prediction: 'B5W-36O5', width: 120, mode: 'A', usedFallback: true, ms: 300 },
  { label: 'BSW-3605', prediction: '', width: 90, mode: 'B', usedFallback: true, ms: 400 },
  { label: 'NRX-7316', prediction: '', width: 90, error: 'boom' }
]);
assert.equal(summary.total, 5);
assert.equal(summary.exact, 1);
assert.equal(summary.exactRate, 0.2);
assert.equal(summary.empty, 1);
assert.equal(summary.errors, 1);
assert.equal(summary.lengthMismatch, 1, 'empty prediction cannot be aligned');
assert.equal(summary.cornerFallback, 2);
assert.equal(summary.avgMs, 250);
assert.deepEqual(Object.keys(summary.byWidth), ['<100', '100-149', '>=200'], 'buckets in size order');
assert.deepEqual(summary.byWidth['>=200'], { total: 1, exact: 1, exactRate: 1, charAcc: 1 });
assert.equal(summary.byWidth['<100'].exact, 0);
assert.equal(summary.byMode['（錯誤）'].total, 1);
assert.equal(summary.byLabel['KAB-8152'].exact, 1);
assert.deepEqual(summary.confusions, [
  { expected: '0', got: 'O', count: 1 },
  { expected: 'B', got: '8', count: 1 },
  { expected: 'S', got: '5', count: 1 }
]);
assert.ok(Math.abs(summary.charAcc - (1 + 6 / 7 + 5 / 7 + 0 + 0) / 5) < 1e-12);

console.log('plate eval metrics contract passed');
