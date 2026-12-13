import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../modules/app/dataset-collector.js', import.meta.url), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const {
  PLATE_CROPPED_EVENT,
  PLATE_OCR_RESULT_EVENT,
  MANIFEST_FILE_NAME,
  isCollectModeRequested,
  isFileSystemAccessSupported,
  normalizePlateLabel,
  buildSampleFileName,
  buildManifestEntry,
  formatLocalIsoTimestamp,
  createDatasetCollector
} = await import(moduleUrl);

// ---- 事件名稱必須與快照編輯器 / OCR 模組發出的一致 ---------------------------
assert.equal(PLATE_CROPPED_EVENT, 'vh:plate-cropped');
assert.equal(PLATE_OCR_RESULT_EVENT, 'vh:plate-ocr-result');
assert.equal(MANIFEST_FILE_NAME, 'manifest.jsonl');
const snapshotSource = await readFile(new URL('../modules/app/snapshot-editor.js', import.meta.url), 'utf8');
const ocrSource = await readFile(new URL('../modules/app/ocr-integration.js', import.meta.url), 'utf8');
assert.match(snapshotSource, /new CustomEvent\('vh:plate-cropped'/);
assert.match(ocrSource, /new CustomEvent\('vh:plate-ocr-result'/);
// 裁切事件必須在觸發 OCR 之前發出
assert.ok(
  snapshotSource.indexOf("'vh:plate-cropped'") < snapshotSource.indexOf('services.ocr.recognize(ocrCanvas)'),
  'vh:plate-cropped must be dispatched before OCR is triggered'
);

// ---- 啟用條件 -------------------------------------------------------------------
assert.equal(isCollectModeRequested('?collect=1'), true);
assert.equal(isCollectModeRequested('?foo=bar&collect=1'), true);
assert.equal(isCollectModeRequested(''), false);
assert.equal(isCollectModeRequested('?collect=0'), false);
assert.equal(isCollectModeRequested('?collect=true'), false);
assert.equal(isFileSystemAccessSupported({ showDirectoryPicker() {} }), true);
assert.equal(isFileSystemAccessSupported({}), false);

// ---- 車牌號碼正規化 ---------------------------------------------------------------
assert.equal(normalizePlateLabel('bkd-5326'), 'BKD-5326');
assert.equal(normalizePlateLabel(' 523 - pxw '), '523-PXW');
assert.equal(normalizePlateLabel('ABCD-1234'), 'ABCD-1234');
assert.equal(normalizePlateLabel('BKD5326'), null, 'missing hyphen');
assert.equal(normalizePlateLabel('A-1234'), null, 'group too short');
assert.equal(normalizePlateLabel('ABCDE-1234'), null, 'group too long');
assert.equal(normalizePlateLabel('../x-1234'), null, 'no path characters survive');
assert.equal(normalizePlateLabel(''), null);
assert.equal(normalizePlateLabel(null), null);

// ---- 檔名與 manifest ------------------------------------------------------------
const fixedDate = new Date(2026, 11, 10, 15, 30, 12);
assert.equal(buildSampleFileName('BKD-5326', fixedDate, 1), 'BKD-5326_20261210-153012_01.png');
assert.equal(buildSampleFileName('BKD-5326', fixedDate, 123), 'BKD-5326_20261210-153012_123.png');
assert.match(formatLocalIsoTimestamp(fixedDate), /^2026-12-10T15:30:12[+-]\d{2}:\d{2}$/);
assert.deepEqual(
  buildManifestEntry({
    file: 'a.png', label: 'BKD-5326', ocr: 'BKD-5Z26', source: 'BKD-5326.mp4', time: 12.43456,
    crop: { x: 1, y: 2, w: 3, h: 4 }, videoSize: [2560, 1440], savedAt: fixedDate
  }),
  {
    file: 'a.png', label: 'BKD-5326', ocr: 'BKD-5Z26', source: 'BKD-5326.mp4', time: 12.435,
    crop: { x: 1, y: 2, w: 3, h: 4 }, videoSize: [2560, 1440], savedAt: formatLocalIsoTimestamp(fixedDate)
  }
);
const sparseEntry = buildManifestEntry({ file: 'b.png', label: 'AB-12', savedAt: fixedDate, time: NaN });
assert.equal(sparseEntry.ocr, null);
// OCR 有執行但沒讀到字元，與沒執行 OCR 要能區分
assert.equal(buildManifestEntry({ file: 'c.png', label: 'AB-12', savedAt: fixedDate, ocr: '' }).ocr, '');
assert.equal(sparseEntry.source, null);
assert.equal(sparseEntry.time, null);

// ---- 模擬 File System Access API -------------------------------------------------
function createMemoryDirectory(name, { permission = 'granted', failWrites = false } = {}) {
  const files = new Map(); // name -> string | Blob
  let state = permission;
  return {
    name,
    files,
    setPermission(value) { state = value; },
    async queryPermission() { return state; },
    async requestPermission() { if (state === 'prompt') state = 'granted'; return state; },
    async getFileHandle(fileName, { create = false } = {}) {
      if (!files.has(fileName)) {
        if (!create) throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
        files.set(fileName, '');
      }
      return {
        async getFile() {
          const content = files.get(fileName);
          return { size: typeof content === 'string' ? Buffer.byteLength(content) : content.size };
        },
        async createWritable({ keepExistingData = false } = {}) {
          if (failWrites) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
          let buffer = keepExistingData ? files.get(fileName) : '';
          let position = 0;
          return {
            async seek(offset) { position = offset; },
            async write(data) {
              if (typeof data === 'string') {
                assert.equal(position, Buffer.byteLength(buffer), 'append must seek to end of file');
                buffer += data;
              } else {
                buffer = data;
              }
            },
            async close() { files.set(fileName, buffer); }
          };
        }
      };
    }
  };
}

function createMemoryHandleStore(initial = null) {
  let stored = initial;
  return { saved: () => stored, load: async () => stored, save: async (handle) => { stored = handle; } };
}

const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
const sample = {
  blob: pngBlob, label: 'bkd-5326', ocr: 'BKD-5Z26', source: 'BKD-5326.mp4', time: 1.5,
  crop: { x: 10, y: 20, w: 96, h: 38 }, videoSize: [2560, 1440]
};

// 未選資料夾不能存
{
  const collector = createDatasetCollector({ win: {}, handleStore: createMemoryHandleStore(), now: () => fixedDate });
  assert.equal(collector.isSupported(), false);
  await assert.rejects(collector.save(sample), /尚未選擇資料夾/);
}

// 選資料夾 → 存兩張 → manifest 兩行
{
  const directory = createMemoryDirectory('plate-dataset');
  const handleStore = createMemoryHandleStore();
  const win = { async showDirectoryPicker(options) { assert.equal(options.mode, 'readwrite'); return directory; } };
  const collector = createDatasetCollector({ win, handleStore, now: () => fixedDate });
  assert.equal(collector.isSupported(), true);
  await collector.pickFolder();
  assert.equal(handleStore.saved(), directory, 'directory handle is persisted');
  assert.deepEqual(collector.getStatus(), { folderName: 'plate-dataset', permission: 'granted', savedCount: 0 });

  const first = await collector.save(sample);
  assert.equal(first.file, 'BKD-5326_20261210-153012_01.png');
  assert.equal(directory.files.get(first.file), pngBlob);
  const second = await collector.save({ ...sample, ocr: null });
  assert.equal(second.file, 'BKD-5326_20261210-153012_02.png');

  const lines = directory.files.get(MANIFEST_FILE_NAME).trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].file, first.file);
  assert.equal(lines[0].label, 'BKD-5326');
  assert.equal(lines[0].ocr, 'BKD-5Z26');
  assert.deepEqual(lines[0].crop, { x: 10, y: 20, w: 96, h: 38 });
  assert.equal(lines[1].ocr, null);
  assert.equal(collector.getStatus().savedCount, 2);

  // 格式錯誤的號碼不寫入任何檔案
  const before = directory.files.size;
  await assert.rejects(collector.save({ ...sample, label: 'BKD5326' }), /格式不正確/);
  await assert.rejects(collector.save({ ...sample, blob: null }), /沒有可儲存的裁切圖/);
  assert.equal(directory.files.size, before);
}

// 檔名已存在時不覆蓋（例如重新整理頁面後序號重來）
{
  const directory = createMemoryDirectory('plate-dataset');
  directory.files.set('BKD-5326_20261210-153012_01.png', 'old');
  const collector = createDatasetCollector({
    win: { showDirectoryPicker: async () => directory }, handleStore: createMemoryHandleStore(), now: () => fixedDate
  });
  await collector.pickFolder();
  const { file } = await collector.save(sample);
  assert.equal(file, 'BKD-5326_20261210-153012_02.png');
  assert.equal(directory.files.get('BKD-5326_20261210-153012_01.png'), 'old');
}

// 重新開啟頁面：還原資料夾但需要重新允許
{
  const directory = createMemoryDirectory('plate-dataset', { permission: 'prompt' });
  const collector = createDatasetCollector({
    win: { showDirectoryPicker: async () => assert.fail('should not pick') },
    handleStore: createMemoryHandleStore(directory),
    now: () => fixedDate
  });
  await collector.restore();
  assert.deepEqual(collector.getStatus(), { folderName: 'plate-dataset', permission: 'prompt', savedCount: 0 });
  await assert.rejects(collector.save(sample), /尚未授權/);
  assert.equal(await collector.requestPermission(), 'granted');
  await collector.save(sample);
  assert.equal(collector.getStatus().savedCount, 1);
}

// 寫入失敗（授權被撤銷）時回報錯誤並標記為需重新授權
{
  const directory = createMemoryDirectory('plate-dataset', { failWrites: true });
  const collector = createDatasetCollector({
    win: { showDirectoryPicker: async () => directory }, handleStore: createMemoryHandleStore(), now: () => fixedDate
  });
  await collector.pickFolder();
  await assert.rejects(collector.save(sample), /denied/);
  assert.equal(collector.getStatus().permission, 'prompt');
  assert.equal(collector.getStatus().savedCount, 0);
}

console.log('dataset collector contract passed');
