/**
 * OnnxPlateReader — 以 ONNX 模型辨識「已裁切」的車牌，在瀏覽器內執行（onnxruntime-web）。
 *
 * 模型：fast-plate-ocr 的全球車牌模型（cct-xs-v2 / cct-s-v2）。
 *   輸入：RGB、128×64、uint8，形狀 [1, 64, 128, 3]（不保持長寬比，OpenCV INTER_LINEAR 縮放）。
 *   輸出 plate：[1, 10, 37]，10 個字元位置 × 字母表機率；取最大者，去掉補位字元 '_'。
 * 模型不輸出分隔線，依台灣車牌格式在英數交界處切成左右兩組（splitTaiwanPlate）。
 *
 * 依賴：全域 ort（onnxruntime-web 的 ort.wasm.min.js）。
 * 用法：
 *   await OnnxPlateReader.load({ baseUrl: '<repo 根目錄 URL>', model: 'xs' });
 *   const { left, right } = await OnnxPlateReader.runPipeline(canvasOrBlob);
 * 呼叫端可先自行下載（例如為了顯示進度）再傳入：load({ wasmBinary, modelData })，
 * 兩者皆為 ArrayBuffer；未傳入時由 onnxruntime 依 baseUrl 自行下載。
 *
 * 純函式（resizeBilinearRGB、decodePlateOutput、splitTaiwanPlate）不依賴 ort，可在 Node 測試。
 */
const OnnxPlateReader = (() => {
  'use strict';

  const MODEL_FILES = {
    xs: 'plate-ocr/models/cct_xs_v2_global.onnx',
    s: 'plate-ocr/models/cct_s_v2_global.onnx'
  };
  const ORT_WASM_DIR = 'onnxruntime/';
  const CONFIG = {
    imgWidth: 128,
    imgHeight: 64,
    slots: 10,
    alphabet: '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_',
    padChar: '_'
  };

  // 與 OpenCV INTER_LINEAR 相同的雙線性縮放（像素中心對齊，邊界夾住）。
  // 輸入 RGBA（ImageData.data），輸出 RGB uint8（HWC）。OpenCV 內部用定點數，個別像素可能差 1。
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

  // 模型輸出 → 字串與每個字元的機率。exclude 列出不可能出現的字元（例如台灣車牌沒有 I、O），
  // 解碼時跳過；補位字元永遠允許。allowed（選用）逐位置指定允許的字元，優先於 exclude。
  function decodePlateOutput(probs, { slots = CONFIG.slots, alphabet = CONFIG.alphabet, padChar = CONFIG.padChar, exclude = '', allowed = null } = {}) {
    const size = alphabet.length;
    let text = '';
    const charProbs = [];
    for (let s = 0; s < slots; s++) {
      let best = -1, bestP = -Infinity;
      for (let k = 0; k < size; k++) {
        const ch = alphabet[k];
        if (allowed) {
          if (!allowed[s].includes(ch)) continue;
        } else if (ch !== padChar && exclude.includes(ch)) continue;
        const p = probs[s * size + k];
        if (p > bestP) { bestP = p; best = k; }
      }
      text += alphabet[best];
      charProbs.push(bestP);
    }
    const trimmed = text.replace(new RegExp(`${padChar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}+$`), '');
    return { text: trimmed.split(padChar).join(''), charProbs: charProbs.slice(0, trimmed.length) };
  }

  // 7 碼車牌固定為 3 英 + 4 數：自由解碼得到 7 碼時，依位置限定字元類型重新解碼，
  // 用模型在該類型中機率最高的字元取代英數混淆（例如 5Z58 → 5258、82C → B2C 中的 8 → B）。
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const DIGITS = '0123456789';
  function decodeWithTaiwanFormat(probs, { exclude = '', formatConstraint = true } = {}) {
    const free = decodePlateOutput(probs, { exclude });
    if (!formatConstraint || free.text.length !== 7) return { ...free, constrained: false };
    const strip = (set) => [...set].filter((ch) => !exclude.includes(ch)).join('');
    const allowed = Array.from({ length: CONFIG.slots }, (_, s) => (
      s < 3 ? strip(LETTERS) : s < 7 ? strip(DIGITS) : CONFIG.padChar
    ));
    return { ...decodePlateOutput(probs, { allowed }), constrained: true };
  }

  // 依台灣車牌格式把不含分隔線的字串切成左右兩組（各 2～4 碼）。
  // 1) 只有一個英數交界且兩側長度合法 → 從交界切（ABC1234、123ABC、AB1234）。
  // 2) 有多個交界 → 取最後一個使右側全為同類（全英或全數）且長度合法的交界。
  // 3) 否則依長度：8→4-4、7→3-4、6→2-4、5→2-3。
  function splitTaiwanPlate(raw) {
    const text = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (text.length < 4) return { left: text, right: '' };
    const isDigit = (ch) => ch >= '0' && ch <= '9';
    const valid = (i) => i >= 2 && i <= 4 && text.length - i >= 2 && text.length - i <= 4;
    const bounds = [];
    for (let i = 1; i < text.length; i++) {
      if (isDigit(text[i]) !== isDigit(text[i - 1])) bounds.push(i);
    }
    let cut = -1;
    if (bounds.length === 1 && valid(bounds[0])) {
      cut = bounds[0];
    } else if (bounds.length > 1) {
      for (let j = bounds.length - 1; j >= 0 && cut < 0; j--) {
        const right = text.slice(bounds[j]);
        const homogeneous = [...right].every((ch) => isDigit(ch) === isDigit(right[0]));
        if (homogeneous && valid(bounds[j])) cut = bounds[j];
      }
    }
    if (cut < 0) cut = ({ 8: 4, 7: 3, 6: 2, 5: 2 })[text.length] ?? Math.ceil(text.length / 2);
    return { left: text.slice(0, cut), right: text.slice(cut) };
  }

  let session = null;
  let loadedModel = null;
  let loadingPromise = null;
  const options = { exclude: '', formatConstraint: true };

  async function load({
    baseUrl = (typeof document !== 'undefined' ? document.baseURI : ''),
    model = 'xs', exclude = '', formatConstraint = true, wasmBinary = null, modelData = null
  } = {}) {
    options.exclude = exclude;
    options.formatConstraint = formatConstraint;
    if (session && loadedModel === model) return;
    if (loadingPromise && loadedModel === model) return loadingPromise;
    if (typeof ort === 'undefined') throw new Error('onnxruntime-web（全域 ort）尚未載入');
    const file = MODEL_FILES[model];
    if (!file) throw new Error(`未知的模型：${model}`);
    loadedModel = model;
    loadingPromise = (async () => {
      // wasmPaths 仍需設定：onnxruntime 會從這裡載入 wasm 的 JS 膠水檔（.mjs）
      ort.env.wasm.wasmPaths = new URL(ORT_WASM_DIR, baseUrl).href;
      if (wasmBinary) ort.env.wasm.wasmBinary = wasmBinary;
      ort.env.wasm.numThreads = 1;
      const modelSource = modelData ? new Uint8Array(modelData) : new URL(file, baseUrl).href;
      session = await ort.InferenceSession.create(modelSource, { executionProviders: ['wasm'] });
    })();
    try {
      await loadingPromise;
    } catch (error) {
      session = null;
      loadedModel = null;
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

  // 與 PlateOCR.runPipeline 相同的回傳欄位（left、right、rawText），方便替換。
  // source：Blob / File / ImageBitmap / HTMLCanvasElement / HTMLImageElement。
  async function runPipeline(source) {
    if (!session) await load();
    const { data, width, height } = await toRgba(source);
    const input = resizeBilinearRGB(data, width, height, CONFIG.imgWidth, CONFIG.imgHeight);
    const tensor = new ort.Tensor('uint8', input, [1, CONFIG.imgHeight, CONFIG.imgWidth, 3]);
    const outputs = await session.run({ [session.inputNames[0]]: tensor });
    const { text, charProbs, constrained } = decodeWithTaiwanFormat(outputs.plate.data, options);
    const { left, right } = splitTaiwanPlate(text);
    return { left, right, rawText: text, charProbs, mode: `onnx-${loadedModel}${constrained ? '-3A4N' : ''}` };
  }

  function isReady() { return !!session; }

  return { CONFIG, MODEL_FILES, load, isReady, runPipeline, resizeBilinearRGB, decodePlateOutput, decodeWithTaiwanFormat, splitTaiwanPlate };
})();
