import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// plate-ocr.js 是一般 script（宣告 const PlateOCR），載入時不會呼叫 OpenCV，
// 因此可以直接取出其中的純函式測試。
const source = await readFile(new URL('../plate-ocr/plate-ocr.js', import.meta.url), 'utf8');
const PlateOCR = new Function(`${source}\nreturn PlateOCR;`)();
const { CONF, selectCharacterRow, inferMissingCharacters, correctGroupType } = PlateOCR;

// 字元定位切割預設開啟，且舊流程仍保留可切換
assert.equal(CONF.charSegEnabled, true);
assert.equal(CONF.charOcrMode, 'line');

// ---- 測試用的字元外框產生器：在 440×140 的校正圖上排一列字 -------------------
const W = CONF.warpWidth, H = CONF.warpHeight;
function charBox(x, { y = 40, w = 40, h = 60, label = x } = {}) {
  return { x, y, w, h, area: Math.round(w * h * 0.5), label };
}
// ABC-1234：左組 3 字、右組 4 字，字距 50，中間的分隔較寬
const left3 = [20, 70, 120].map((x) => charBox(x));
const right4 = [200, 250, 300, 350].map((x) => charBox(x));
const dot = { x: 168, y: 66, w: 8, h: 8, area: 50, label: 'dot' };

// ---- selectCharacterRow --------------------------------------------------------
{
  const row = selectCharacterRow([...left3, dot, ...right4], W, H);
  assert.equal(row.chars.length, 7);
  assert.equal(row.splitIndex, 3);
  assert.equal(row.separator, 'dot', 'separator dot decides the split');
  assert.ok(!row.chars.includes(dot), 'dot is not a character');
}
{
  // 沒有圓點：以明顯最寬的間隙分組
  const row = selectCharacterRow([...left3, ...right4], W, H);
  assert.equal(row.splitIndex, 3);
  assert.equal(row.separator, 'gap');
}
{
  // 字距平均（沒有明顯間隙）：7 碼依格式推定為 3-4
  const even = [20, 70, 120, 170, 220, 270, 320].map((x) => charBox(x));
  const row = selectCharacterRow(even, W, H);
  assert.equal(row.splitIndex, 3);
  assert.equal(row.separator, 'format');
}
{
  // 雜訊被排除：整片背景黑塊、車牌外框線、螺絲孔、高度不同的貼紙字
  const noise = [
    { x: 0, y: 0, w: 440, h: 30, area: 9000, label: 'frame' },
    { x: 0, y: 0, w: 60, h: 140, area: 7000, label: 'blob' },
    { x: 100, y: 5, w: 10, h: 10, area: 70, label: 'screw' },
    { x: 380, y: 110, w: 12, h: 20, area: 150, label: 'sticker' },
  ];
  const row = selectCharacterRow([...noise, ...left3, dot, ...right4], W, H);
  assert.equal(row.chars.length, 7);
  assert.deepEqual(row.chars.map((c) => c.label), [...left3, ...right4].map((c) => c.label));
}
{
  // 被透視校正橫向拉寬的字（高/寬 < 0.9）仍算字元
  const wide = [20, 75, 130, 210, 265, 320, 375].map((x) => charBox(x, { w: 50, h: 40 }));
  const row = selectCharacterRow(wide, W, H);
  assert.equal(row?.chars.length, 7);
}
{
  // 找不到可信的字元列 → null，並記錄原因
  const diag = {};
  assert.equal(selectCharacterRow(left3, W, H, CONF, diag), null);
  assert.equal(diag.reason, 'too-few-candidates');
  const tooMany = Array.from({ length: 9 }, (_, i) => charBox(10 + i * 47));
  const diag2 = {};
  assert.equal(selectCharacterRow(tooMany, W, H, CONF, diag2), null);
  assert.equal(diag2.reason, 'row-size');
}

// ---- inferMissingCharacters ----------------------------------------------------
{
  // 2-4：推算左側漏抓的一碼（位置 = 第一碼往左一個字距）
  const row = { chars: [left3[1], left3[2], ...right4], splitIndex: 2, charHeight: 60 };
  const proposals = inferMissingCharacters(row, W);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].side, 'left');
  assert.equal(proposals[0].x, 20);
  assert.equal(proposals[0].w, 40);
  assert.equal(proposals[0].h, 60);
}
{
  // 3-2：推算右側漏抓的兩碼
  const row = { chars: [...left3, right4[0], right4[1]], splitIndex: 3, charHeight: 60 };
  const proposals = inferMissingCharacters(row, W);
  assert.deepEqual(proposals.map((p) => [p.side, p.x]), [['right', 300], ['right', 350]]);
}
{
  // 3-4 已完整、或推算位置超出圖片 → 不推算
  assert.deepEqual(inferMissingCharacters({ chars: [...left3, ...right4], splitIndex: 3, charHeight: 60 }, W), []);
  const atEdge = { chars: [charBox(10), charBox(60), ...right4], splitIndex: 2, charHeight: 60 };
  assert.deepEqual(inferMissingCharacters(atEdge, W), []);
}

// ---- correctGroupType ----------------------------------------------------------
assert.equal(correctGroupType('Z316'), '2316', 'digit group: Z→2, S-like stays digits');
assert.equal(correctGroupType('B172'), '8172');
assert.equal(correctGroupType('B9S9'), 'B9S9', 'tie (2 letters, 2 digits): unchanged');
assert.equal(correctGroupType('D312'), '0312');
assert.equal(correctGroupType('KA8'), 'KAB', 'letter group: 8→B');
assert.equal(correctGroupType('5UZ'), 'SUZ');
assert.equal(correctGroupType('NE5'), 'NES');
assert.equal(correctGroupType('A1'), 'A1', 'tie: unchanged');
assert.equal(correctGroupType('KGC'), 'KGC');
assert.equal(correctGroupType('7316'), '7316');
assert.equal(correctGroupType(''), '');

console.log('plate ocr character segmentation contract passed');
