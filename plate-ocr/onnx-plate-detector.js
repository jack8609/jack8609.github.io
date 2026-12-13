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
 * 呼叫端可先自行下載（例如為了顯示進度）再傳入：load({ wasmBinary, modelData })，兩者皆為 ArrayBuffer。
 *
 * 純函式（letterboxParams、letterboxToTensor、parseDetections、cropRectWithMargin）不依賴 ort，可在 Node 測試。
 */
const OnnxPlateDetector = (() => {
  'use strict';

  const MODEL_FILE = 'plate-ocr/models/yolo-v9-t-640-license-plates-end2end.onnx';
  const ORT_WASM_DIR = 'onnxruntime/';
  const CONFIG = {
    size: 640,
    padValue: 114,
    // 分數門檻、留白比例在 doc/PLATE_OCR_NOTES.md「自動偵測車牌」一節說明依據
    threshold: 0.1,
    // 點選候選框後的裁切留白（車牌框寬高的倍數：左、上、右、下）：手動框相對偵測框的中位數
    margin: { left: 0.13, top: 0.22, right: 0.11, bottom: 0.26 }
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

  // source：Blob / File / ImageBitmap / HTMLCanvasElement / HTMLImageElement / ImageData。
  // 回傳原圖像素座標的框（浮點數），依分數由高到低。
  async function detect(source, { threshold = CONFIG.threshold } = {}) {
    if (!session) await load();
    const { data, width, height } = (typeof ImageData !== 'undefined' && source instanceof ImageData)
      ? source : await toRgba(source);
    const lb = letterboxToTensor(data, width, height);
    const tensor = new ort.Tensor('float32', lb.data, [1, 3, CONFIG.size, CONFIG.size]);
    const outputs = await session.run({ [session.inputNames[0]]: tensor });
    const out = outputs[session.outputNames[0]];
    return parseDetections(out.data, out.dims, lb, width, height, { threshold });
  }

  function isReady() { return !!session; }

  return { CONFIG, MODEL_FILE, load, isReady, detect, letterboxParams, letterboxToTensor, parseDetections, cropRectWithMargin };
})();
