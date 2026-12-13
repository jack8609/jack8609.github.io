/* =========================================================================
 * 車牌辨識批次評估頁面
 * 讀取樣本資料夾 → 逐張執行 PlateOCR.runPipeline → 與正確答案比對並彙總。
 * 不修改辨識流程本身；PlateOCR 由 plate-eval.html 以一般 <script> 載入，
 * 依專案規範使用裸識別字（不可用 window.PlateOCR）。
 * ========================================================================= */
import {
  parseLabelFromFileName,
  normalizePrediction,
  charAccuracy,
  summarize
} from './plate-eval-metrics.js';

const IMAGE_PATTERN = /\.(png|jpe?g|jfif|webp|bmp)$/i;
const STAGES = [
  ['corners', '四角偵測'],
  ['warp', '透視校正'],
  ['morph', '二值化＋形態學'],
  ['split', '群組切割'],
  ['leftGroup', '左群組'],
  ['rightGroup', '右群組']
];

const $ = (selector) => document.querySelector(selector);
const folderInput = $('#folder');
const runButton = $('#run');
const downloadButton = $('#download');
const progressEl = $('#progress');
const statusEl = $('#status');

let samples = [];
let results = [];
let report = null;
let running = false;

function setStatus(text, className = 'muted') {
  statusEl.textContent = text;
  statusEl.className = className;
}

function percent(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function shortMode(mode) {
  const match = /^情境 ([A-Z])/.exec(mode || '');
  return match ? `情境 ${match[1]}` : (mode || '');
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of children) node.append(child);
  return node;
}

// 逐字標示錯誤（長度相同才能對齊；否則整串標示）
function renderPlateDiff(label, prediction) {
  const span = el('span', { className: 'plate' });
  if (!prediction) {
    span.append(el('span', { className: 'wrong', textContent: '（空白）' }));
    return span;
  }
  const aligned = label.replace(/-/g, '').length === prediction.replace(/-/g, '').length;
  if (!aligned) {
    span.append(el('span', { className: prediction === label ? '' : 'wrong', textContent: prediction }));
    return span;
  }
  const expectedChars = label.replace(/-/g, '');
  let index = 0;
  for (const char of prediction) {
    if (char === '-') { span.append('-'); continue; }
    const wrong = char !== expectedChars[index];
    span.append(wrong ? el('span', { className: 'wrong', textContent: char }) : char);
    index += 1;
  }
  return span;
}

async function readManifest(files) {
  const manifestFile = files.find((file) => file.name === 'manifest.jsonl');
  const entries = new Map();
  if (!manifestFile) return entries;
  const text = await manifestFile.text();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.file) entries.set(entry.file, entry);
    } catch {
      // 壞掉的一行略過，不影響其他樣本
    }
  }
  return entries;
}

folderInput.addEventListener('change', async () => {
  const files = [...folderInput.files];
  // 只取資料夾第一層，避免把子資料夾（例如舊的評估輸出）混進來
  const topLevel = files.filter((file) => (file.webkitRelativePath || file.name).split('/').length <= 2);
  const manifest = await readManifest(topLevel);
  const skipped = [];
  samples = topLevel
    .filter((file) => IMAGE_PATTERN.test(file.name))
    .map((file) => {
      const entry = manifest.get(file.name);
      const label = entry?.label || parseLabelFromFileName(file.name);
      if (!label) skipped.push(file.name);
      return { file, label, entry };
    })
    .filter((sample) => sample.label)
    .sort((a, b) => a.file.name.localeCompare(b.file.name));

  const folderName = (files[0]?.webkitRelativePath || '').split('/')[0] || '（未知）';
  const parts = [`資料夾「${folderName}」：${samples.length} 張可評估`];
  if (manifest.size) parts.push(`manifest ${manifest.size} 筆`);
  if (skipped.length) parts.push(`${skipped.length} 張無法判斷車牌號碼而略過（${skipped.slice(0, 3).join('、')}${skipped.length > 3 ? '…' : ''}）`);
  setStatus(parts.join('，'), skipped.length ? 'warn' : 'muted');
  runButton.disabled = !samples.length;
  report = null;
  downloadButton.disabled = true;
  window.__plateEvalFolder = folderName;
});

function imageSize(file) {
  return createImageBitmap(file).then((bitmap) => {
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close?.();
    return size;
  });
}

// 目前使用的辨識引擎（runPipeline 介面相同）；開始評估時依網址參數決定
let engine = null;

async function evaluateSample(sample, index) {
  // 寬高設為 0：只有被 PlateOCR 實際畫過（cv.imshow 會設定尺寸）的階段才顯示
  const canvases = Object.fromEntries(STAGES.map(([key]) => [key, el('canvas', { width: 0, height: 0 })]));
  const size = await imageSize(sample.file);
  const width = sample.entry?.crop?.w ?? size.width;
  const height = sample.entry?.crop?.h ?? size.height;
  const base = {
    index: index + 1,
    file: sample.file.name,
    label: sample.label,
    width,
    height,
    source: sample.entry?.source ?? null
  };
  const started = performance.now();
  try {
    const result = await engine.runPipeline(sample.file, canvases);
    const prediction = normalizePrediction(result);
    return {
      record: {
        ...base,
        prediction,
        rawText: result.rawText ?? '',
        mode: result.mode ?? '',
        charSeg: result.charSeg ?? null,
        charSegFailure: result.charSegFailure ?? null,
        usedFallback: !!result.usedFallback,
        ms: Math.round(performance.now() - started)
      },
      canvases
    };
  } catch (error) {
    return {
      record: { ...base, prediction: '', error: error?.message || String(error), ms: Math.round(performance.now() - started) },
      canvases
    };
  }
}

function renderResultRow(record, canvases, file) {
  const tbody = $('#results tbody');
  const exact = !record.error && record.prediction === record.label;
  const thumb = el('img', { className: 'thumb', alt: record.label, src: URL.createObjectURL(file) });
  const predictionCell = record.error
    ? el('span', { className: 'bad', textContent: `錯誤：${record.error}` })
    : renderPlateDiff(record.label, record.prediction);
  const row = el('tr', { className: 'result-row' }, [
    el('td', { textContent: record.index }),
    el('td', {}, [thumb]),
    el('td', {}, [el('span', { className: 'plate', textContent: record.label })]),
    el('td', {}, [predictionCell, el('span', { className: exact ? 'ok' : 'bad', textContent: exact ? ' ✓' : ' ✗' })]),
    el('td', { className: 'num', textContent: record.error ? '—' : percent(charAccuracy(record.label, record.prediction)) }),
    el('td', { className: 'num', textContent: `${record.width}×${record.height}` }),
    el('td', { textContent: shortMode(record.mode) || '—' }),
    el('td', { className: record.usedFallback ? 'warn' : '', textContent: record.usedFallback ? '兜底' : '回報成功' }),
    el('td', { className: 'num', textContent: `${(record.ms / 1000).toFixed(1)}s` }),
    el('td', { className: 'muted', textContent: record.file })
  ]);
  row.dataset.exact = String(exact);

  const stages = el('div', { className: 'stages' }, STAGES
    .filter(([key]) => canvases[key].width > 0 && canvases[key].height > 0)
    .map(([key, title]) => el('figure', {}, [canvases[key], el('figcaption', { textContent: title })])));
  const detailContent = [stages];
  if (record.rawText) detailContent.push(el('div', { className: 'muted', textContent: `引擎原始輸出：${JSON.stringify(record.rawText)}` }));
  if (record.mode) detailContent.push(el('div', { className: 'muted', textContent: `路徑：${record.mode}` }));
  const detail = el('tr', { className: 'detail-row', hidden: true }, [el('td', { colSpan: 10 }, detailContent)]);
  detail.dataset.exact = String(exact);
  row.addEventListener('click', () => { detail.hidden = !detail.hidden; });
  tbody.append(row, detail);
  applyFilter();
}

function applyFilter() {
  const onlyWrong = document.querySelector('input[name="filter"]:checked')?.value === 'wrong';
  for (const row of document.querySelectorAll('#results tbody tr.result-row')) {
    const hide = onlyWrong && row.dataset.exact === 'true';
    row.hidden = hide;
    if (hide) row.nextElementSibling.hidden = true;
  }
}
for (const radio of document.querySelectorAll('input[name="filter"]')) radio.addEventListener('change', applyFilter);

function renderTable(table, headers, rows) {
  table.replaceChildren(
    el('thead', {}, [el('tr', {}, headers.map(([text, num]) => el('th', { className: num ? 'num' : '', textContent: text })))]),
    el('tbody', {}, rows.map((cells) => el('tr', {}, cells.map(([text, num]) => el('td', { className: num ? 'num' : '', textContent: text })))))
  );
}

function groupRows(groups, labelOf = (key) => key) {
  return Object.entries(groups).map(([key, g]) => [
    [labelOf(key)], [g.total, true], [`${g.exact}（${percent(g.exactRate)}）`, true], [percent(g.charAcc), true]
  ]);
}

function renderSummary(summary) {
  const stats = [
    ['整串完全正確', `${summary.exact} / ${summary.total}`, percent(summary.exactRate)],
    ['平均字元正確率', percent(summary.charAcc), ''],
    ['結果空白', summary.empty, ''],
    ['四角偵測回報失敗（兜底）', summary.cornerFallback, ''],
    ['執行錯誤', summary.errors, ''],
    ['平均耗時', summary.avgMs === null ? '—' : `${(summary.avgMs / 1000).toFixed(1)}s`, '']
  ];
  $('#stats').replaceChildren(...stats.map(([label, value, sub]) => el('div', { className: 'stat' }, [
    el('div', { className: 'value', textContent: value }),
    el('div', { className: 'label', textContent: sub ? `${label}（${sub}）` : label })
  ])));

  const groupHeaders = [['分組'], ['張數', true], ['完全正確', true], ['字元正確率', true]];
  renderTable($('#by-width'), [['裁切寬度 (px)'], ...groupHeaders.slice(1)], groupRows(summary.byWidth));
  renderTable($('#by-mode'), [['路徑'], ...groupHeaders.slice(1)], groupRows(summary.byMode, shortMode));
  renderTable($('#by-label'), [['車牌'], ...groupHeaders.slice(1)], groupRows(summary.byLabel));
  const confusionRows = summary.confusions.slice(0, 15).map((c) => [[`${c.expected} → ${c.got}`], [c.count, true]]);
  if (summary.lengthMismatch) confusionRows.push([[`（長度不符無法對齊：${summary.lengthMismatch} 張）`], ['', true]]);
  renderTable($('#confusions'), [['正確 → 辨識'], ['次數', true]], confusionRows);

  $('#summary').hidden = false;
  $('#breakdown').hidden = false;
}

runButton.addEventListener('click', async () => {
  if (running || !samples.length) return;
  // 網址參數可切換辨識設定，方便比較新舊版本：
  //   ?engine=onnx[&model=xs|s][&exclude=IO][&format=0]  改用 ONNX 引擎（OnnxPlateReader）；exclude 為解碼時排除的字元，format=0 關閉 7 碼 3 英 4 數限制
  //   ?charseg=0                停用字元定位切割（情境 D），即舊流程
  //   ?conf.charTargetHeight=32 覆寫任一 PlateOCR.CONF 參數（值以 JSON 解析）
  const params = new URLSearchParams(location.search);
  const engineName = params.get('engine') || 'tesseract';
  if (engineName === 'onnx') {
    if (typeof OnnxPlateReader === 'undefined' || typeof ort === 'undefined') {
      setStatus('ONNX 引擎尚未載入（需要 onnxruntime/ 與 plate-ocr/models/）', 'bad');
      return;
    }
    const model = params.get('model') || 'xs';
    const exclude = params.get('exclude') || '';
    const formatConstraint = params.get('format') !== '0';
    try {
      setStatus(`載入 ONNX 模型 ${model}…`);
      await OnnxPlateReader.load({ baseUrl: new URL('../', location.href).href, model, exclude, formatConstraint });
    } catch (error) {
      setStatus(`ONNX 模型載入失敗：${error?.message || error}`, 'bad');
      return;
    }
    engine = OnnxPlateReader;
    const config = { engine: 'onnx', model, exclude, formatConstraint };
    return runEvaluation(config, `ONNX 模型 ${model}${exclude ? `，排除 ${exclude}` : ''}，7 碼格式限制：${formatConstraint ? '開' : '關'}`);
  }
  if (typeof PlateOCR === 'undefined') {
    setStatus('PlateOCR 尚未載入，請確認頁面是透過 HTTP 伺服器開啟', 'bad');
    return;
  }
  engine = PlateOCR;
  const overrides = {};
  if (params.has('charseg')) overrides.charSegEnabled = params.get('charseg') !== '0';
  for (const [key, value] of params) {
    if (!key.startsWith('conf.')) continue;
    const name = key.slice(5);
    if (!(name in PlateOCR.CONF)) { setStatus(`未知的設定：${name}`, 'bad'); return; }
    try { overrides[name] = JSON.parse(value); } catch { overrides[name] = value; }
  }
  Object.assign(PlateOCR.CONF, overrides);
  const config = { engine: 'tesseract', charSegEnabled: PlateOCR.CONF.charSegEnabled, overrides };
  return runEvaluation(config, `字元定位切割：${config.charSegEnabled ? '開' : '關'}${Object.keys(overrides).length ? `，覆寫 ${JSON.stringify(overrides)}` : ''}`);
});

async function runEvaluation(config, configText) {

  running = true;
  runButton.disabled = true;
  folderInput.disabled = true;
  downloadButton.disabled = true;
  results = [];
  $('#results tbody').replaceChildren();
  $('#results-section').hidden = false;
  progressEl.hidden = false;
  progressEl.max = samples.length;
  progressEl.value = 0;
  const started = performance.now();

  for (let i = 0; i < samples.length; i++) {
    setStatus(`評估中 ${i + 1} / ${samples.length}：${samples[i].file.name}（第一張需下載辨識引擎）`);
    const { record, canvases } = await evaluateSample(samples[i], i);
    results.push(record);
    renderResultRow(record, canvases, samples[i].file);
    progressEl.value = i + 1;
    renderSummary(summarize(results));
  }

  const summary = summarize(results);
  report = {
    generatedAt: new Date().toString(),
    folder: window.__plateEvalFolder || null,
    userAgent: navigator.userAgent,
    totalSeconds: Math.round((performance.now() - started) / 100) / 10,
    config,
    summary,
    results
  };
  window.__plateEvalReport = report;
  renderSummary(summary);
  setStatus(`完成：${summary.total} 張，耗時 ${report.totalSeconds} 秒（${configText}）`, 'ok');
  running = false;
  runButton.disabled = false;
  folderInput.disabled = false;
  downloadButton.disabled = false;
}

downloadButton.addEventListener('click', () => {
  if (!report) return;
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
  const link = el('a', { href: URL.createObjectURL(blob), download: `plate-eval-${report.folder || 'result'}-${stamp}.json` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
