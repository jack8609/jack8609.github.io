import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const calls = {
  events: [],
  toasts: []
};
const plate1 = {
  value: '',
  dispatchEvent(event) {
    calls.events.push({ target: 'plate1', type: event.type });
  }
};
const plate2 = {
  value: '',
  dispatchEvent(event) {
    calls.events.push({ target: 'plate2', type: event.type });
  }
};

globalThis.window = {
  dispatchEvent(event) {
    calls.dispatched = event;
    return true;
  },
  ViolationHelper: {
    config: {
      ocrScripts: [
        { url: './onnxruntime/ort.wasm.min.js', label: '辨識執行環境' },
        { url: './plate-ocr/onnx-plate-reader.js', label: '車牌辨識模組' }
      ],
      ocrAssets: {}
    },
    state: { ocr: { libsPromise: null, isBusy: false, isAutoEnabled: false } },
    services: {},
    modules: {
      violationEditor: {
        // 與 violation-editor.js 的 setPlate 相同規則：各段最多 4 碼、空段落不動
        setPlate(left, right) {
          let filled = false;
          for (const [el, value] of [[plate1, left], [plate2, right]]) {
            if (!value) continue;
            el.value = value.slice(0, 4);
            el.dispatchEvent({ type: 'input' });
            filled = true;
          }
          return filled;
        }
      }
    },
    utils: {
      toast(message) {
        calls.toasts.push(message);
      }
    }
  }
};
globalThis.OnnxPlateReader = {
  isReady: () => true,
  async runPipeline(input) {
    calls.pipelineInput = input;
    if (input.fail) throw new Error('模擬辨識失敗');
    return { left: 'ABCD9', right: '12345' };
  }
};

globalThis.OnnxPlateDetector = {
  isReady: () => true,
  async detect() { return [{ x1: 100, y1: 50, x2: 200, y2: 80, score: 0.9 }]; },
  async detectTiles(image, base, { onTile } = {}) {
    for (let i = 1; i <= 4; i++) onTile?.(i, 4);
    return [{ x1: 400, y1: 150, x2: 440, y2: 170, score: 0.5 }];
  },
  tileRects: () => [{}, {}, {}, {}],
  CONFIG: { previewMargin: 'tight' },
  cropRectWithMargin: (box, w, h, margin) => (margin === 'tight'
    ? { x: box.x1 - 2, y: box.y1 - 1, w: 104, h: 32 }
    : { x: box.x1 - 10, y: box.y1 - 5, w: 120, h: 40 })
};

const source = await readFile(new URL('../modules/app/ocr-integration.js', import.meta.url), 'utf8');
assert.match(source, /typeof OnnxPlateReader !== 'undefined'/);
assert.match(source, /OnnxPlateReader\.runPipeline\(canvas\)/);
assert.doesNotMatch(source, /window\.OnnxPlateReader|PlateOCR\./);
assert.doesNotMatch(source, /getElementById\('ve-/, '車牌欄位只能透過 modules.violationEditor 存取');
// 偵測優先在背景執行緒跑：引擎載入後啟動 worker；worker 無法用或失敗時退回主執行緒；
// 影像以 transfer 傳入；已取消（換縮圖）時通知 worker 停止
assert.match(source, /startDetectorWorker\(assets\.wasmBinary, detectorModel\);/);
assert.match(source, /const worker = await detectorWorker;\s*if \(worker\) \{\s*try \{\s*return await detectInWorker\(/);
assert.match(source, /worker\.postMessage\(\{ type: 'detect', id, bitmap \}, \[bitmap\]\)/);
assert.match(source, /worker\.postMessage\(\{ type: 'cancel', id \}\)/);
const workerSource = await readFile(new URL('../plate-ocr/plate-detector-worker.js', import.meta.url), 'utf8');
for (const type of ['ready', 'init-error', 'progress', 'partial', 'done', 'error']) {
  assert.match(workerSource, new RegExp(`type: '${type}'`), `worker 必須回覆 ${type}`);
}
assert.match(workerSource, /isCancelled = \(\) => cancelled\.has\(id\)/);
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const { initializeOcrIntegration } = await import(moduleUrl);
initializeOcrIntegration();

const { services, state, config } = window.ViolationHelper;
assert.deepEqual(Object.keys(services.ocr).sort(), ['detect', 'load', 'recognize']);
assert.equal(config.ocrScripts.at(-1).url, './plate-ocr/onnx-plate-reader.js');
await services.ocr.load();
assert.equal(state.ocr.libsPromise, null);

const canvas = { width: 200, height: 100 };
await services.ocr.recognize(canvas);
assert.equal(plate1.value, 'ABCD');
assert.equal(plate2.value, '1234');
assert.deepEqual(calls.events, [
  { target: 'plate1', type: 'input' },
  { target: 'plate2', type: 'input' }
]);
assert.equal(calls.pipelineInput, canvas, '直接把 canvas 交給引擎');
// 辨識結果以事件通知其他模組（樣本收集模式），canvas 用來對應裁切
assert.equal(calls.dispatched.type, 'vh:plate-ocr-result');
assert.equal(calls.dispatched.detail.left, 'ABCD9');
assert.equal(calls.dispatched.detail.right, '12345');
assert.equal(calls.dispatched.detail.canvas, canvas);
assert.equal(state.ocr.isBusy, false);
assert.deepEqual(calls.toasts, ['辨識車牌中...', '車牌辨識完成：ABCD9-12345（請核對）']);

// 辨識忙碌中被略過時也要通知，收集模式才不會一直等待
const busyCanvas = { fail: true };
calls.pipelineInput = null;
state.ocr.isBusy = true;
await services.ocr.recognize(busyCanvas);
assert.equal(calls.dispatched.detail.canvas, busyCanvas);
assert.equal(calls.dispatched.detail.error, 'busy');
assert.equal(calls.pipelineInput, null, '忙碌時不可執行辨識');
state.ocr.isBusy = false;

// 辨識失敗時通知錯誤
const failingCanvas = { fail: true };
await services.ocr.recognize(failingCanvas);
assert.equal(calls.dispatched.detail.canvas, failingCanvas);
assert.match(calls.dispatched.detail.error, /模擬辨識失敗/);
assert.equal(state.ocr.isBusy, false);

// 偵測：回傳框並附上加留白的裁切範圍
// 先以 onPartial 回報整張的結果，再補上切塊找到的框；整張的框物件不變
let partial = null;
const found = await services.ocr.detect({ naturalWidth: 640, naturalHeight: 360 }, { onPartial: (b) => { partial = b; } });
assert.equal(partial.length, 1);
assert.equal(found.length, 2);
assert.equal(found[0], partial[0]);
assert.deepEqual(found[0].crop, { x: 90, y: 45, w: 120, h: 40 });
assert.deepEqual(found[1].crop, { x: 390, y: 145, w: 120, h: 40 });
// 截圖小圖用 CONFIG.previewMargin 的較緊範圍
assert.deepEqual(found[0].previewCrop, { x: 98, y: 49, w: 104, h: 32 });
assert.deepEqual(found[1].previewCrop, { x: 398, y: 149, w: 104, h: 32 });
// 已取消（換縮圖）時不做切塊、不回報
partial = null;
const cancelled = await services.ocr.detect({ naturalWidth: 640, naturalHeight: 360 }, { onPartial: (b) => { partial = b; }, isCancelled: () => true });
assert.equal(cancelled.length, 1);
assert.equal(partial, null);

// 進度回報：先整張，再逐塊（0/4 → 4/4）；取消後不再回報切塊進度
const progress = [];
await services.ocr.detect({ naturalWidth: 640, naturalHeight: 360 }, { onProgress: (p) => progress.push(`${p.stage} ${p.done}/${p.total}`) });
assert.deepEqual(progress, ['full 0/1', 'tiles 0/4', 'tiles 1/4', 'tiles 2/4', 'tiles 3/4', 'tiles 4/4']);
progress.length = 0;
await services.ocr.detect({ naturalWidth: 640, naturalHeight: 360 }, { onProgress: (p) => progress.push(p.stage), isCancelled: () => true });
assert.deepEqual(progress, ['full']);

console.log('ocr integration contract passed');