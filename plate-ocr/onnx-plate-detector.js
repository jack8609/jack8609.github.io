/**
 * OnnxPlateDetector — 在整張畫面中找出所有車牌的位置，在瀏覽器內執行（onnxruntime-web）。
 *
 * 模型：open-image-models 的 YOLOv9 車牌偵測器 `yolo-v9-t-640-license-plate-end2end`（MIT）。
 *   輸入 images：float32 [1, 3, 640, 640]（NCHW、RGB、0～1）。
 *   輸出 output0：float32 [N, 7]，每列為 [batch, x1, y1, x2, y2, class, score]，座標在 640×640 的
 *   letterbox 影像上；模型已內建 NMS（end2end），不必再做。
 * 前處理與座標換算照 open_image_models/detection/core/yolo_v9/ 的 preprocess.py、postprocess.py：
 *   - letterbox：等比縮放（INTER_LINEAR，允許放大）到長邊 640，兩側補灰色 (114,114,114)；
 *     縮放後尺寸 round(原尺寸 × r)，補邊 top/left = round(dh − 0.1)、round(dw − 0.1)，dw/dh 為浮點數。
 *   - 還原：x = (x − dw) / r、y = (y − dh) / r（用浮點數 dw/dh，不是整數補邊）。
 *
 * 依賴：全域 ort（onnxruntime-web 的 ort.wasm.min.js）。
 * 用法：
 *   await OnnxPlateDetector.load({ baseUrl: '<repo 根目錄 URL>' });
 *   const boxes = await OnnxPlateDetector.detect(canvas);  // [{ x1, y1, x2, y2, score }]，原圖像素
 *   // 遠處小車牌：整張縮到 640 後太小，再切 2×2 重疊區塊各偵測一次，只補回與既有框不重疊的新框
 *   const more = await OnnxPlateDetector.detectTiles(canvas, boxes);
 * 呼叫端可先自行下載（例如為了顯示進度）再傳入：load({ wasmBinary, modelData })，兩者皆為 ArrayBuffer。
 *
 * 純函式（letterboxParams、letterboxToTensor、parseDetections、cropRectWithMargin、tileRects、
 * dropTileEdgeBoxes、addNonOverlapping、cropRgba）不依賴 ort，可在 Node 測試。
 */
const OnnxPlateDetector = (() => {
  'use strict';

  const MODEL_FILE = 'plate-ocr/models/yolo-v9-t-640-license-plates-end2end.onnx';
  const ORT_WASM_DIR = 'onnxruntime/';
  const CONFIG = {
    size: 640,
    padValue: 114,
    // 分數門檻、留白比例在 doc/PLATE_OCR_NOTES.md「自動偵測車牌」一節說明依據
    threshold: 0.2,
    // 切塊：每塊佔畫面寬高的比例（2×2、互相重疊）；貼著區塊內側邊緣幾像素內的框視為被切到的半框
    tile: { w: 0.55, h: 0.56, edge: 4 },
    // 點選候選框後的裁切留白（車牌框寬高的倍數：左、上、右、下）：手動框相對偵測框的中位數
    margin: { left: 0.13, top: 0.22, right: 0.11, bottom: 0.26 },
    // 截圖上的車牌小圖用較貼緊的留白（使用者要求）；送去辨識的裁切仍用上面的 margin
    previewMargin: { left: 0.05, top: 0.1, right: 0.05, bottom: 0.1 }
  };

  // Python 的 round() 是四捨六入五成雙；letterbox 的尺寸計算照它做，才能與 Python 版完全一致。
  function roundHalfEven(v) {
    const f = Math.floor(v);
    const d = v - f;
    if (d > 0.5) return f + 1;
    if (d < 0.5) return f;
    return f % 2 === 0 ? f : f + 1;
  }

  // 對應 preprocess.letterbox 的幾何部分。
  function letterboxParams(srcW, srcH, size = CONFIG.size) {
    const r = Math.min(size / srcH, size / srcW);
    const newW = roundHalfEven(srcW * r);
    const newH = roundHalfEven(srcH * r);
    const dw = (size - newW) / 2;
    const dh = (size - newH) / 2;
    return { r, newW, newH, dw, dh, padLeft: roundHalfEven(dw - 0.1), padTop: roundHalfEven(dh - 0.1) };
  }

  // 與 OpenCV INTER_LINEAR 相同的雙線性縮放（同 onnx-plate-reader.js 的 resizeBilinearRGB）。
  // 輸入 RGBA，輸出 RGB uint8（HWC）。
  function resizeBilinearRGB(rgba, srcW, srcH, dstW, dstH) {
    const out = new Uint8Array(dstW * dstH * 3);
    const scaleX = srcW / dstW;
    const scaleY = srcH / dstH;
    const axis = (dst, scale, size) => {
      let f = (dst + 0.5) * scale - 0.5;
      let i0 = Math.floor(f);
      let w = f - i0;
      if (i0 < 0) { i0 = 0; w = 0; }
      if (i0 >= size - 1) { i0 = size - 1; w = 0; }
      return [i0, Math.min(i0 + 1, size - 1), w];
    };
    const xs = Array.from({ length: dstW }, (_, x) => axis(x, scaleX, srcW));
    for (let y = 0; y < dstH; y++) {
      const [y0, y1, wy] = axis(y, scaleY, srcH);
      for (let x = 0; x < dstW; x++) {
        const [x0, x1, wx] = xs[x];
        const p00 = (y0 * srcW + x0) * 4, p01 = (y0 * srcW + x1) * 4;
        const p10 = (y1 * srcW + x0) * 4, p11 = (y1 * srcW + x1) * 4;
        const o = (y * dstW + x) * 3;
        for (let c = 0; c < 3; c++) {
          const top = rgba[p00 + c] * (1 - wx) + rgba[p01 + c] * wx;
          const bottom = rgba[p10 + c] * (1 - wx) + rgba[p11 + c] * wx;
          out[o + c] = Math.round(top * (1 - wy) + bottom * wy);
        }
      }
    }
    return out;
  }

  // RGBA 原圖 → 模型輸入（Float32Array，CHW、RGB、/255，補邊為 114/255）與換算座標用的參數。
  function letterboxToTensor(rgba, srcW, srcH, size = CONFIG.size) {
    const lb = letterboxParams(srcW, srcH, size);
    // 尺寸相同時縮放公式等於原圖（Python 版此時跳過 resize）
    const rgb = resizeBilinearRGB(rgba, srcW, srcH, lb.newW, lb.newH);
    const plane = size * size;
    const data = new Float32Array(3 * plane).fill(CONFIG.padValue / 255);
    for (let y = 0; y < lb.newH; y++) {
      const row = (y + lb.padTop) * size + lb.padLeft;
      for (let x = 0; x < lb.newW; x++) {
        const i = (y * lb.newW + x) * 3;
        const o = row + x;
        data[o] = rgb[i] / 255;
        data[plane + o] = rgb[i + 1] / 255;
        data[2 * plane + o] = rgb[i + 2] / 255;
      }
    }
    return { data, ...lb };
  }

  // 模型輸出 → 原圖座標的框，依分數由高到低。對應 postprocess.convert_to_detection_result，
  // 但保留浮點座標（Python 版最後以 int() 截斷）並夾在畫面內；夾完沒有面積的框丟掉。
  function parseDetections(output, dims, { r, dw, dh }, srcW, srcH, { threshold = CONFIG.threshold } = {}) {
    const cols = dims[dims.length - 1];
    if (cols < 7) throw new Error(`偵測模型輸出的形狀不符：[${dims.join(', ')}]`);
    const rows = output.length / cols;
    const clamp = (v, max) => Math.min(Math.max(v, 0), max);
    const boxes = [];
    for (let i = 0; i < rows; i++) {
      const o = i * cols;
      if (output[o] !== 0) continue; // batch 索引：只送一張
      const score = output[o + 6];
      if (!(score >= threshold)) continue;
      const x1 = clamp((output[o + 1] - dw) / r, srcW);
      const y1 = clamp((output[o + 2] - dh) / r, srcH);
      const x2 = clamp((output[o + 3] - dw) / r, srcW);
      const y2 = clamp((output[o + 4] - dh) / r, srcH);
      if (x2 <= x1 || y2 <= y1) continue;
      boxes.push({ x1, y1, x2, y2, score, cls: output[o + 5] });
    }
    return boxes.sort((a, b) => b.score - a.score);
  }

  // 偵測框加四邊留白（框寬高的倍數）→ 整數裁切範圍 { x, y, w, h }，夾在畫面內。
  function cropRectWithMargin(box, srcW, srcH, margin = CONFIG.margin) {
    const bw = box.x2 - box.x1;
    const bh = box.y2 - box.y1;
    const x1 = Math.max(0, Math.round(box.x1 - margin.left * bw));
    const y1 = Math.max(0, Math.round(box.y1 - margin.top * bh));
    const x2 = Math.min(srcW, Math.round(box.x2 + margin.right * bw));
    const y2 = Math.min(srcH, Math.round(box.y2 + margin.bottom * bh));
    return { x: x1, y: y1, w: Math.max(1, x2 - x1), h: Math.max(1, y2 - y1) };
  }

  // 2×2 重疊區塊（左上、右上、左下、右下），整數像素
  function tileRects(srcW, srcH, tile = CONFIG.tile) {
    const w = Math.round(srcW * tile.w), h = Math.round(srcH * tile.h);
    const rects = [];
    for (const y of [0, srcH - h]) for (const x of [0, srcW - w]) rects.push({ x, y, w, h });
    return rects;
  }

  // 區塊內偵測到的框（區塊座標）→ 丟掉貼著區塊內側邊緣的半框（貼著畫面外緣的保留），換成原圖座標
  function dropTileEdgeBoxes(boxes, rect, srcW, srcH, edge = CONFIG.tile.edge) {
    const inner = { l: rect.x > 0, t: rect.y > 0, r: rect.x + rect.w < srcW, b: rect.y + rect.h < srcH };
    return boxes
      .filter((b) => !((inner.l && b.x1 < edge) || (inner.t && b.y1 < edge)
        || (inner.r && b.x2 > rect.w - edge) || (inner.b && b.y2 > rect.h - edge)))
      .map((b) => ({ ...b, x1: b.x1 + rect.x, y1: b.y1 + rect.y, x2: b.x2 + rect.x, y2: b.y2 + rect.y }));
  }

  // 把 extra 中與 base（及彼此）不重疊的框依分數加入：IoU > 0.3 或被包含 70% 以上視為同一個車牌。
  // base 的物件原樣保留（畫面上已顯示的候選不會換位置），回傳新加入的框。
  function addNonOverlapping(base, extra) {
    const same = (a, b) => {
      const iw = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
      const ih = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
      const inter = iw * ih;
      const sa = (a.x2 - a.x1) * (a.y2 - a.y1), sb = (b.x2 - b.x1) * (b.y2 - b.y1);
      return inter / (sa + sb - inter) > 0.3 || inter / Math.min(sa, sb) > 0.7;
    };
    const kept = [...base];
    const added = [];
    for (const b of [...extra].sort((p, q) => q.score - p.score)) {
      if (kept.some((k) => same(b, k))) continue;
      kept.push(b);
      added.push(b);
    }
    return added;
  }

  // 從 RGBA 原圖切出一塊（仍為 RGBA）
  function cropRgba(rgba, srcW, rect) {
    const out = new Uint8ClampedArray(rect.w * rect.h * 4);
    for (let y = 0; y < rect.h; y++) {
      const from = ((rect.y + y) * srcW + rect.x) * 4;
      out.set(rgba.subarray(from, from + rect.w * 4), y * rect.w * 4);
    }
    return out;
  }

  let session = null;
  let loadingPromise = null;

  async function load({
    baseUrl = (typeof document !== 'undefined' ? document.baseURI : ''),
    wasmBinary = null, modelData = null
  } = {}) {
    if (session) return;
    if (loadingPromise) return loadingPromise;
    if (typeof ort === 'undefined') throw new Error('onnxruntime-web（全域 ort）尚未載入');
    loadingPromise = (async () => {
      // 與 OnnxPlateReader 共用同一份 ort 設定；先載入的一方設定即可，重複設定相同值無害
      ort.env.wasm.wasmPaths = new URL(ORT_WASM_DIR, baseUrl).href;
      if (wasmBinary) ort.env.wasm.wasmBinary = wasmBinary;
      ort.env.wasm.numThreads = 1;
      const modelSource = modelData ? new Uint8Array(modelData) : new URL(MODEL_FILE, baseUrl).href;
      session = await ort.InferenceSession.create(modelSource, { executionProviders: ['wasm'] });
    })();
    try {
      await loadingPromise;
    } catch (error) {
      session = null;
      throw error;
    } finally {
      loadingPromise = null;
    }
  }

  async function toRgba(source) {
    const bitmap = source instanceof ImageBitmap ? source : await createImageBitmap(source);
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(bitmap.width, bitmap.height)
      : Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    const size = { width: bitmap.width, height: bitmap.height };
    if (bitmap !== source) bitmap.close?.();
    return { data, ...size };
  }

  async function runOnRgba(data, width, height, threshold) {
    const lb = letterboxToTensor(data, width, height);
    const tensor = new ort.Tensor('float32', lb.data, [1, 3, CONFIG.size, CONFIG.size]);
    const outputs = await session.run({ [session.inputNames[0]]: tensor });
    const out = outputs[session.outputNames[0]];
    return parseDetections(out.data, out.dims, lb, width, height, { threshold });
  }

  const readRgba = async (source) => ((typeof ImageData !== 'undefined' && source instanceof ImageData)
    ? source : toRgba(source));

  // source：Blob / File / ImageBitmap / HTMLCanvasElement / HTMLImageElement / ImageData。
  // 回傳原圖像素座標的框（浮點數），依分數由高到低。
  async function detect(source, { threshold = CONFIG.threshold } = {}) {
    if (!session) await load();
    const { data, width, height } = await readRgba(source);
    return runOnRgba(data, width, height, threshold);
  }

  // 切 2×2 區塊再偵測，回傳與 base（通常是 detect 的結果）不重疊的新框，依分數由高到低。
  // isCancelled()（選用）在每塊之間檢查，回傳 true 就提早結束並回傳 []。
  // onTile(done, total)（選用）每做完一塊回報一次，供顯示進度；可回傳 Promise（例如讓瀏覽器先重繪）。
  async function detectTiles(source, base = [], { threshold = CONFIG.threshold, isCancelled = () => false, onTile = null } = {}) {
    if (!session) await load();
    const { data, width, height } = await readRgba(source);
    const found = [];
    const rects = tileRects(width, height);
    for (const [i, rect] of rects.entries()) {
      if (isCancelled()) return [];
      const boxes = await runOnRgba(cropRgba(data, width, rect), rect.w, rect.h, threshold);
      found.push(...dropTileEdgeBoxes(boxes, rect, width, height));
      await onTile?.(i + 1, rects.length);
    }
    return addNonOverlapping(base, found);
  }

  function isReady() { return !!session; }

  return {
    CONFIG, MODEL_FILE, load, isReady, detect, detectTiles,
    letterboxParams, letterboxToTensor, parseDetections, cropRectWithMargin,
    tileRects, dropTileEdgeBoxes, addNonOverlapping, cropRgba
  };
})();
