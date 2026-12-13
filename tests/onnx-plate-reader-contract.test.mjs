import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// onnx-plate-reader.js 是一般 script（宣告 const OnnxPlateReader），載入時不需要 ort，
// 因此可以直接取出純函式測試。範例車牌皆為虛構。
const source = await readFile(new URL('../plate-ocr/onnx-plate-reader.js', import.meta.url), 'utf8');
const reader = new Function(`${source}\nreturn OnnxPlateReader;`)();
const { CONFIG, resizeBilinearRGB, decodePlateOutput, decodeWithTaiwanFormat, splitTaiwanPlate } = reader;

assert.deepEqual(Object.keys(reader).sort(),
  ['CONFIG', 'MODEL_FILES', 'decodePlateOutput', 'decodeWithTaiwanFormat', 'isReady', 'load', 'resizeBilinearRGB', 'runPipeline', 'splitTaiwanPlate']);
assert.doesNotMatch(source, /window\.ort|window\.OnnxPlateReader/);
assert.equal(reader.isReady(), false);

// ---- splitTaiwanPlate ----------------------------------------------------------
const split = (text) => { const { left, right } = splitTaiwanPlate(text); return `${left}-${right}`; };
assert.equal(split('ABC1234'), 'ABC-1234');   // 新式 3 英 4 數
assert.equal(split('AB1234'), 'AB-1234');     // 舊式 2 英 4 數
assert.equal(split('1234AB'), '1234-AB');
assert.equal(split('123ABC'), '123-ABC');     // 機車 3 數 3 英
assert.equal(split('ABC123'), 'ABC-123');
assert.equal(split('abc-1234'), 'ABC-1234');  // 容忍小寫與分隔線
assert.equal(split('A1B2345'), 'A1B-2345');   // 多個交界：取右側同類的最後一個交界
assert.equal(split('ABCDEFG'), 'ABC-DEFG');   // 沒有交界：依長度
assert.equal(split('12345678'), '1234-5678');
assert.equal(split('ABC'), 'ABC-');            // 太短：不切
assert.equal(split(''), '-');

// ---- decodePlateOutput ---------------------------------------------------------
// 依字串產生 one-hot 機率，未用到的位置放補位字元
function probsFor(text, { second = null } = {}) {
  const size = CONFIG.alphabet.length;
  const probs = new Float32Array(CONFIG.slots * size);
  for (let s = 0; s < CONFIG.slots; s++) {
    const ch = s < text.length ? text[s] : CONFIG.padChar;
    probs[s * size + CONFIG.alphabet.indexOf(ch)] = 0.9;
    if (second && second[s]) probs[s * size + CONFIG.alphabet.indexOf(second[s])] = 0.5;
  }
  return probs;
}
{
  const { text, charProbs } = decodePlateOutput(probsFor('ABC1234'));
  assert.equal(text, 'ABC1234');
  assert.equal(charProbs.length, 7);
  assert.ok(charProbs.every((p) => Math.abs(p - 0.9) < 1e-6));
}
{
  // 第 2 碼最可能是 O、其次是 D：排除 O 時取 D
  const probs = probsFor('AOC1234', { second: [null, 'D'] });
  assert.equal(decodePlateOutput(probs).text, 'AOC1234');
  assert.equal(decodePlateOutput(probs, { exclude: 'IO' }).text, 'ADC1234');
}

// ---- decodeWithTaiwanFormat：7 碼時前 3 碼限英文、後 4 碼限數字 -----------------
{
  // 第 5 碼最可能是 Z、其次是 2；第 1 碼最可能是 8、其次是 B
  const probs = probsFor('8BC1Z34', { second: ['B', null, null, null, '2'] });
  assert.equal(decodePlateOutput(probs).text, '8BC1Z34');
  const fixed = decodeWithTaiwanFormat(probs);
  assert.equal(fixed.text, 'BBC1234');
  assert.equal(fixed.constrained, true);
  assert.equal(decodeWithTaiwanFormat(probs, { formatConstraint: false }).text, '8BC1Z34');
  // 6 碼格式多種，不限制
  const six = decodeWithTaiwanFormat(probsFor('AB1Z34', { second: [null, null, null, '2'] }));
  assert.equal(six.text, 'AB1Z34');
  assert.equal(six.constrained, false);
}

// ---- resizeBilinearRGB ---------------------------------------------------------
function rgbaImage(w, h, fn) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b] = fn(x, y);
    data.set([r, g, b, 255], (y * w + x) * 4);
  }
  return data;
}
{
  // 同尺寸：原樣輸出（去掉 alpha）
  const img = rgbaImage(5, 3, (x, y) => [x * 40, y * 80, 7]);
  const out = resizeBilinearRGB(img, 5, 3, 5, 3);
  assert.deepEqual([...out.slice(0, 6)], [0, 0, 7, 40, 0, 7]);
  assert.deepEqual([...out.slice(-3)], [160, 160, 7]);
}
{
  // 剛好縮小一半：每個輸出像素等於對應 2×2 區塊的平均（OpenCV INTER_LINEAR 的性質）
  const img = rgbaImage(4, 2, (x, y) => [x * 10 + y * 100, 0, 255 - x * 10]);
  const out = resizeBilinearRGB(img, 4, 2, 2, 1);
  assert.deepEqual([...out], [55, 0, 250, 75, 0, 230]);
}
{
  // 模型輸入尺寸
  const img = rgbaImage(300, 120, () => [10, 20, 30]);
  const out = resizeBilinearRGB(img, 300, 120, CONFIG.imgWidth, CONFIG.imgHeight);
  assert.equal(out.length, CONFIG.imgWidth * CONFIG.imgHeight * 3);
  assert.deepEqual([...out.slice(0, 3)], [10, 20, 30]);
}

console.log('onnx plate reader contract passed');
