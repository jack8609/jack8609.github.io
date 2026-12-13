import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

globalThis.window = {
  ViolationHelper: {
    modules: {},
    state: { ocr: { isAutoEnabled: false } },
    services: { ocr: { recognize: async () => {} } },
    utils: {
      getPlateFromInputs() { return ''; },
      toLocalTimestamp(date) {
        const d = date instanceof Date ? date : new Date(date);
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
      }
    }
  }
};
globalThis.document = {
  getElementById() {
    return {};
  },
  createElement() {
    return { getContext() { return {}; } };
  }
};

const source = await readFile(new URL('../modules/app/snapshot-editor.js', import.meta.url), 'utf8');
assert.match(source, /export function createSnapshotEditor\(\)/);
assert.match(source, /services\.ocr\?\.recognize/);
assert.match(source, /services\.ocr\.recognize\(c\)/);
assert.doesNotMatch(source, /PlateOCR\.runPipeline|window\.PlateOCR/);
// 車牌優先命名 + 本機時間戳（不可再用 UTC 的 toISOString）
assert.doesNotMatch(source, /toISOString/);
assert.match(source, /utils\.getPlateFromInputs\(\)/);
assert.match(source, /utils\.toLocalTimestamp\(/);
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const { createSnapshotEditor } = await import(moduleUrl);
const editorLite = createSnapshotEditor();

assert.deepEqual(Object.keys(editorLite).sort(), ['init', 'isReady', 'loadSnapshot']);
assert.equal(editorLite.isReady(), false);

// 車牌裁切必須取自已擷取的縮圖，不可讀即時影片畫面（擷取後影片可能已播放或跳轉）
assert.doesNotMatch(source, /drawImage\(videoEl/);
assert.doesNotMatch(source, /videoEl\.videoWidth|videoEl\.videoHeight/);
assert.match(source, /drawImage\(staticImage, finalCropCoords\.x1/);

// 車牌裁切事件的時間與尺寸也以擷取的縮圖為準
assert.match(source, /time: snapshotTime/);
assert.match(source, /videoSize: \[staticImage\.naturalWidth, staticImage\.naturalHeight\]/);

// 是否自動辨識由 state 決定，不可直接查違規編輯器的 DOM
assert.match(source, /state\.ocr\.isAutoEnabled/);
// 自動偵測候選車牌：只在勾選自動辨識時偵測；點選候選＝用它的加留白範圍走同一個 confirmCropArea
assert.match(source, /if \(!state\.ocr\.isAutoEnabled \|\| !services\.ocr\?\.detect\) return;/);
assert.match(source, /services\.ocr\.detect\(staticImage, \{/);
assert.match(source, /isCancelled: \(\) => seq !== detectSeq/);
assert.match(source, /finalCropCoords = \{ x1: x, y1: y, x2: x \+ w, y2: y \+ h \};\s*confirmCropArea\(\);/);
// 候選只是 DOM 提示，不得畫進任何 canvas（最終截圖與標註圖層）
assert.doesNotMatch(source, /plateCandidates[^\n]*ctx\.|ctx\.[^\n]*plateCandidates/);
assert.match(source, /function loadSnapshot[\s\S]*?clearCandidates\(\);/);
assert.doesNotMatch(source, /getElementById\('ve-/);

// 換縮圖時不可重複建立 ResizeObserver
assert.match(source, /!overlayResizeObserver/);

// Ctrl+Z：焦點在輸入欄位時交還給瀏覽器
const { shouldHandleUndoShortcut, findLatestEdit } = await import(moduleUrl);
const key = (overrides) => ({ key: 'z', ctrlKey: true, target: { tagName: 'DIV' }, ...overrides });
assert.equal(shouldHandleUndoShortcut(key()), true);
assert.equal(shouldHandleUndoShortcut(key({ ctrlKey: false, metaKey: true })), true);
assert.equal(shouldHandleUndoShortcut(key({ key: 'Z' })), true);
assert.equal(shouldHandleUndoShortcut(key({ target: { tagName: 'INPUT' } })), false);
assert.equal(shouldHandleUndoShortcut(key({ target: { tagName: 'textarea' } })), false);
assert.equal(shouldHandleUndoShortcut(key({ target: { tagName: 'SELECT' } })), false);
assert.equal(shouldHandleUndoShortcut(key({ target: { tagName: 'DIV', isContentEditable: true } })), false);
assert.equal(shouldHandleUndoShortcut(key({ shiftKey: true })), false, 'Ctrl+Shift+Z 是重做');
assert.equal(shouldHandleUndoShortcut(key({ ctrlKey: false })), false);
assert.equal(shouldHandleUndoShortcut(key({ key: 'y' })), false);

// 撤銷依建立順序：最後建立的先刪，不論種類
assert.equal(findLatestEdit({ shapes: [], mosaics: [], texts: [] }), null);
assert.deepEqual(
  findLatestEdit({ shapes: [{ seq: 1 }, { seq: 4 }], mosaics: [{ seq: 2 }], texts: [{ seq: 3 }] }),
  { kind: 'shapes', index: 1 }
);
assert.deepEqual(
  findLatestEdit({ shapes: [{ seq: 2 }], mosaics: [], texts: [{ seq: 1 }] }),
  { kind: 'shapes', index: 0 },
  '先寫文字再畫框，撤銷應刪框'
);
assert.match(source, /drawnShapes\.push\(\{ \.\.\.currentShape, seq: \+\+editSeq \}\)/);
assert.match(source, /mosaicItems\.push\(\{.*seq: \+\+editSeq/);
assert.match(source, /textItems\.push\(\{.*seq: \+\+editSeq/);

console.log('snapshot editor contract passed');