/**
 * 車牌偵測的背景執行緒（Web Worker）：偵測在這裡跑，主頁面不會因推論而卡頓。
 *
 * 訊息（主頁面 → worker）：
 *   { type: 'init', scripts: [ort.wasm.min.js 與 onnx-plate-detector.js 的絕對網址], baseUrl, wasmBinary, modelData }
 *   { type: 'detect', id, bitmap }   bitmap：ImageBitmap（以 transfer 傳入）
 *   { type: 'cancel', id }           例如已換縮圖：做完目前這一塊就停
 * 回覆（worker → 主頁面）：
 *   { type: 'ready' } / { type: 'init-error', message }
 *   { type: 'progress', id, stage: 'full' | 'tiles', done, total }
 *   { type: 'partial', id, boxes }   整張偵測的結果
 *   { type: 'done', id, added }      切塊補找到的新框（與整張不重疊）；取消時為 []
 *   { type: 'error', id, message }
 * 框的格式同 OnnxPlateDetector.detect：{ x1, y1, x2, y2, score, cls }，原圖像素。
 */
/* global OnnxPlateDetector */
'use strict';

let ready = null;
const cancelled = new Set();
// 讓出一次事件迴圈，cancel 訊息才有機會在切塊之間被處理
const yieldTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

function toImageData(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

async function runDetect(id, bitmap) {
  const isCancelled = () => cancelled.has(id);
  try {
    await ready;
    const image = toImageData(bitmap);
    self.postMessage({ type: 'progress', id, stage: 'full', done: 0, total: 1 });
    const boxes = await OnnxPlateDetector.detect(image);
    self.postMessage({ type: 'partial', id, boxes });
    await yieldTurn();
    if (isCancelled()) { self.postMessage({ type: 'done', id, added: [] }); return; }
    const total = OnnxPlateDetector.tileRects(image.width, image.height).length;
    self.postMessage({ type: 'progress', id, stage: 'tiles', done: 0, total });
    const added = await OnnxPlateDetector.detectTiles(image, boxes, {
      isCancelled,
      onTile: async (done, n) => {
        self.postMessage({ type: 'progress', id, stage: 'tiles', done, total: n });
        await yieldTurn();
      }
    });
    self.postMessage({ type: 'done', id, added });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  } finally {
    cancelled.delete(id);
  }
}

self.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    ready = (async () => {
      importScripts(...data.scripts);
      await OnnxPlateDetector.load({ baseUrl: data.baseUrl, wasmBinary: data.wasmBinary, modelData: data.modelData });
    })();
    try {
      await ready;
      self.postMessage({ type: 'ready' });
    } catch (error) {
      self.postMessage({ type: 'init-error', message: error?.message || String(error) });
    }
  } else if (data.type === 'cancel') {
    cancelled.add(data.id);
  } else if (data.type === 'detect') {
    runDetect(data.id, data.bitmap);
  }
};
