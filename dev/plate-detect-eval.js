// 車牌偵測批次評估（開發者工具）。結果放在 window.__plateDetectReport，統計由
// tools/plate-eval/summarize-detect-eval.mjs 計算。這裡只量測，不改變偵測或辨識流程。
'use strict';

const params = new URLSearchParams(location.search);
const THRESHOLD = Number(params.get('threshold') ?? 0.1);
// ?tiles=1：再切 2×2 區塊偵測，補上與整張結果不重疊的框（標記 tile: true）
const TILES = params.get('tiles') === '1';
// 預設比較的留白（車牌框寬高的倍數：左、上、右、下）
const MARGINS = (params.get('margins') || '0,0,0,0;0.1,0.2,0.1,0.2;0.15,0.3,0.15,0.3;0.25,0.45,0.25,0.45;0.35,0.6,0.35,0.6')
  .split(';').map((s) => {
    const [left, top, right, bottom] = s.split(',').map(Number);
    return { key: s, left, top, right, bottom };
  });

const $ = (id) => document.getElementById(id);
let files = [];

$('folder').addEventListener('change', (e) => {
  files = [...e.target.files].filter((f) => f.webkitRelativePath.split('/').length === 2);
  $('status').textContent = `${files.length} 個檔案`;
  $('run').disabled = !files.some((f) => f.name === 'manifest.jsonl');
});

function cropCanvas(bitmap, { x, y, w, h }) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d').drawImage(bitmap, x, y, w, h, 0, 0, w, h);
  return c;
}

async function read(canvas) {
  const t0 = performance.now();
  const r = await OnnxPlateReader.runPipeline(canvas);
  return { text: r.right ? `${r.left}-${r.right}` : r.left, ms: Math.round(performance.now() - t0) };
}

async function run() {
  $('run').disabled = true;
  const base = new URL('../', location.href).href;
  await Promise.all([OnnxPlateReader.load({ baseUrl: base }), OnnxPlateDetector.load({ baseUrl: base })]);
  const byName = new Map(files.map((f) => [f.name, f]));
  const manifest = (await byName.get('manifest.jsonl').text()).split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const records = [];
  for (const [i, entry] of manifest.entries()) {
    $('status').textContent = `${i + 1} / ${manifest.length}`;
    const file = byName.get(entry.file);
    if (!file) continue;
    const bitmap = await createImageBitmap(file);
    const t0 = performance.now();
    const boxes = await OnnxPlateDetector.detect(bitmap, { threshold: THRESHOLD });
    const detectMs = Math.round(performance.now() - t0);
    let tileMs = 0;
    if (TILES) {
      const t1 = performance.now();
      const added = await OnnxPlateDetector.detectTiles(bitmap, boxes, { threshold: THRESHOLD });
      tileMs = Math.round(performance.now() - t1);
      boxes.push(...added.map((b) => ({ ...b, tile: true })));
    }
    const manual = await read(cropCanvas(bitmap, entry.crop));
    // 每個框都以各種留白辨識；哪些算候選、使用者會點哪一個，由統計腳本依門檻決定
    const candidates = [];
    for (const box of boxes) {
      const reads = {};
      for (const m of MARGINS) {
        reads[m.key] = await read(cropCanvas(bitmap, OnnxPlateDetector.cropRectWithMargin(box, bitmap.width, bitmap.height, m)));
      }
      candidates.push({ box: [box.x1, box.y1, box.x2, box.y2], score: box.score, tile: !!box.tile, reads });
    }
    records.push({ file: entry.file, label: entry.label, crop: entry.crop, size: [bitmap.width, bitmap.height], detectMs, tileMs, manual, candidates });
    bitmap.close();
  }
  window.__plateDetectReport = { threshold: THRESHOLD, margins: MARGINS.map((m) => m.key), records };
  $('status').textContent = `完成 ${records.length} 張`;
  const avg = (k) => Math.round(records.reduce((s, r) => s + r[k], 0) / records.length);
  $('summary').textContent = `平均偵測 ${avg('detectMs')} ms，切塊另加 ${avg('tileMs')} ms`;
}

$('run').addEventListener('click', () => run().catch((e) => {
  $('status').textContent = `錯誤：${e.message}`;
  window.__plateDetectReport = { error: e.message };
}));
