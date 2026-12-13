import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// onnx-plate-detector.js 是一般 script（宣告 const OnnxPlateDetector），載入時不需要 ort，
// 因此可以直接取出純函式測試。
const source = await readFile(new URL('../plate-ocr/onnx-plate-detector.js', import.meta.url), 'utf8');
const detector = new Function(`${source}\nreturn OnnxPlateDetector;`)();
const { CONFIG, letterboxParams, letterboxToTensor, parseDetections, cropRectWithMargin } = detector;

assert.deepEqual(Object.keys(detector).sort(),
  ['CONFIG', 'MODEL_FILE', 'cropRectWithMargin', 'detect', 'isReady', 'letterboxParams', 'letterboxToTensor', 'load', 'parseDetections']);
assert.doesNotMatch(source, /window\.ort|window\.OnnxPlateDetector/);
assert.equal(detector.isReady(), false);
assert.equal(detector.MODEL_FILE, 'plate-ocr/models/yolo-v9-t-640-license-plates-end2end.onnx');
assert.equal(CONFIG.size, 640);
assert.equal(CONFIG.padValue, 114);

// ---- letterboxParams（數值照 Python preprocess.letterbox 算出） -----------------
assert.deepEqual(letterboxParams(2560, 1440),
  { r: 0.25, newW: 640, newH: 360, dw: 0, dh: 140, padLeft: 0, padTop: 140 });
assert.deepEqual(letterboxParams(1920, 1080),
  { r: 1 / 3, newW: 640, newH: 360, dw: 0, dh: 140, padLeft: 0, padTop: 140 });
// 直式畫面：左右補邊
assert.deepEqual(letterboxParams(1080, 1920),
  { r: 1 / 3, newW: 360, newH: 640, dw: 140, dh: 0, padLeft: 140, padTop: 0 });
// 小圖會放大（scaleup=True）
assert.deepEqual(letterboxParams(320, 320), { r: 2, newW: 640, newH: 640, dw: 0, dh: 0, padLeft: 0, padTop: 0 });
// 奇數補邊：dw = 0.5 → 左 round(0.4)=0，右邊多 1；換算座標用浮點數 dw
{
  const p = letterboxParams(639, 640);
  assert.equal(p.newW, 639);
  assert.equal(p.dw, 0.5);
  assert.equal(p.padLeft, 0);
}
// 四捨六入五成雙：1000×1001 → r=640/1001，寬 = 639.36…；另以 x.5 剛好的例子驗證
{
  // 寬 5、高 8 → r = 80，寬 400，高 640
  const p = letterboxParams(5, 8);
  assert.equal(p.newW, 400);
  assert.equal(p.dw, 120);
  // 寬 13、高 1280 → r = 0.5，寬 6.5 → Python round 為 6（偶數）
  const q = letterboxParams(13, 1280);
  assert.equal(q.newW, 6);
  assert.equal(q.dw, 317);
  assert.equal(q.padLeft, 317);
}

// ---- letterboxToTensor ---------------------------------------------------------
{
  // 4×2 純色圖（R=255、G=0、B=51）→ 放大到 640×320，上下各補 160
  const w = 4, h = 2;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) rgba.set([255, 0, 51, 255], i * 4);
  const t = letterboxToTensor(rgba, w, h);
  assert.equal(t.data.length, 3 * 640 * 640);
  assert.equal(t.padTop, 160);
  const plane = 640 * 640;
  const at = (c, y, x) => t.data[c * plane + y * 640 + x];
  // 補邊為 114/255，三個通道相同
  for (const c of [0, 1, 2]) {
    assert.equal(at(c, 0, 0), Math.fround(114 / 255));
    assert.equal(at(c, 159, 320), Math.fround(114 / 255));
    assert.equal(at(c, 480, 639), Math.fround(114 / 255));
  }
  // 影像區：CHW 依 R、G、B 順序（Python 版 BGR→RGB 後送入），除以 255
  assert.equal(at(0, 160, 0), 1);
  assert.equal(at(1, 300, 300), 0);
  assert.equal(at(2, 479, 639), Math.fround(51 / 255));
}

// ---- parseDetections -----------------------------------------------------------
{
  const lb = letterboxParams(2560, 1440); // r=0.25、dh=140
  // [batch, x1, y1, x2, y2, class, score]
  const out = new Float32Array([
    0, 100, 200, 140, 212, 0, 0.6,   // → (400, 240)-(560, 288)
    0, 10, 150, 30, 160, 0, 0.2,     // 低於門檻
    0, 600, 480, 660, 510, 0, 0.9,   // 超出右下 → 夾到 2560×1440
    0, 300, 100, 340, 130, 0, 0.8,   // 整框在上方補邊內 → 夾完沒有面積
    1, 100, 200, 140, 212, 0, 0.99   // 其他 batch
  ]);
  const boxes = parseDetections(out, [5, 7], lb, 2560, 1440, { threshold: 0.25 });
  assert.equal(boxes.length, 2);
  // 依分數排序
  assert.deepEqual(boxes.map((b) => b.score.toFixed(1)), ['0.9', '0.6']);
  assert.deepEqual([boxes[1].x1, boxes[1].y1, boxes[1].x2, boxes[1].y2], [400, 240, 560, 288]);
  assert.deepEqual([boxes[0].x1, boxes[0].y1, boxes[0].x2, boxes[0].y2], [2400, 1360, 2560, 1440]);
  // 預設門檻 0.1：低分框也是候選
  assert.equal(CONFIG.threshold, 0.1);
  assert.equal(parseDetections(out, [5, 7], lb, 2560, 1440).length, 3);
  // 沒有偵測到任何東西
  assert.deepEqual(parseDetections(new Float32Array(0), [0, 7], lb, 2560, 1440), []);
  // 形狀不符
  assert.throws(() => parseDetections(new Float32Array(6), [1, 6], lb, 2560, 1440), /形狀不符/);
}
{
  // 直式畫面：換算時減掉左側補邊
  const lb = letterboxParams(1080, 1920); // r=1/3、dw=140
  const [b] = parseDetections(new Float32Array([0, 150, 300, 190, 315, 0, 0.7]), [1, 7], lb, 1080, 1920);
  assert.ok(Math.abs(b.x1 - 30) < 1e-9 && Math.abs(b.x2 - 150) < 1e-9);
  assert.ok(Math.abs(b.y1 - 900) < 1e-9 && Math.abs(b.y2 - 945) < 1e-9);
}

// ---- cropRectWithMargin --------------------------------------------------------
{
  const box = { x1: 1000, y1: 500, x2: 1100, y2: 530 }; // 100×30
  assert.deepEqual(cropRectWithMargin(box, 2560, 1440, { left: 0.2, top: 0.5, right: 0.3, bottom: 1 }),
    { x: 980, y: 485, w: 150, h: 75 });
  // 貼近邊緣時夾在畫面內
  assert.deepEqual(cropRectWithMargin({ x1: 5, y1: 2, x2: 105, y2: 32 }, 120, 40, { left: 0.5, top: 0.5, right: 0.5, bottom: 0.5 }),
    { x: 0, y: 0, w: 120, h: 40 });
  // 預設留白
  const r = cropRectWithMargin(box, 2560, 1440);
  assert.equal(r.x, Math.round(1000 - CONFIG.margin.left * 100));
  assert.equal(r.y, Math.round(500 - CONFIG.margin.top * 30));
}

console.log('onnx-plate-detector contract: ok');
