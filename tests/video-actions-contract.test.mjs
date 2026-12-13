import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dom = {
  fileInput: {},
  fileInfo: {},
  preview: {},
  startRange: { value: '0' },
  endRange: { value: '0' },
  btnClip: {},
  btnDownloadFull: {},
  btnThumbnail: {},
  shotPreviewBox: {}
};

const ffmpegCalls = { written: [], executed: [], read: [], deleted: [] };
const ffmpegInstance = {
  async writeFile(name) { ffmpegCalls.written.push(name); },
  async exec(args) { ffmpegCalls.executed.push(args); },
  async readFile(name) { ffmpegCalls.read.push(name); return { buffer: new Uint8Array([1, 2, 3]).buffer }; },
  async deleteFile(name) { ffmpegCalls.deleted.push(name); }
};

const downloads = [];
const enabledCalls = [];
let plateInputs = { 've-plate1': '', 've-plate2': '' };
globalThis.document = {
  getElementById(id) {
    return Object.prototype.hasOwnProperty.call(plateInputs, id) ? { value: plateInputs[id] } : null;
  }
};

globalThis.window = {
  ViolationHelper: {
    config: { ffmpeg: { remuxArgs: [] } },
    dom,
    state: { video: {}, ffmpeg: { isReady: true } },
    services: {
      ffmpeg: { instance: ffmpegInstance, ready: async () => ffmpegInstance },
      timeline: { resetClipUI() {} }
    },
    modules: { editorLite: {} },
    utils: {
      errlog() {},
      fileToUint8Array: async () => new Uint8Array([0]),
      inferInputName: () => 'input.mp4',
      log() {},
      revokeURL() {},
      setActionsEnabled(enabled) { enabledCalls.push(enabled); },
      toast() {},
      triggerDownloadFromBlob(_blob, filename) { downloads.push(filename); },
      getPlateFromInputs() {
        const p1 = (plateInputs['ve-plate1'] || '').trim();
        const p2 = (plateInputs['ve-plate2'] || '').trim();
        if (p1 && p2) return `${p1}-${p2}`;
        return p1 || p2 || '';
      },
      getBaseNameWithoutExt(name) {
        return (name || '').replace(/\.[^./\\]+$/, '');
      }
    }
  }
};

const source = await readFile(new URL('../modules/app/video-actions.js', import.meta.url), 'utf8');
assert.match(source, /export function initializeVideoActions\(\)/);
assert.match(source, /await services\.ffmpeg\.ready\(\)/);
assert.match(source, /services\.timeline\.resetClipUI/);
assert.match(source, /modules\.editorLite/);
assert.match(source, /getPlateFromInputs/);
assert.match(source, /getBaseNameWithoutExt/);
assert.doesNotMatch(source, /state\.ffmpeg\.instance/);
// 原始 .TS：背景解析內嵌 GPS（換檔後的結果丟掉）；擷取縮圖時依當下秒數填違規日期時間
assert.match(source, /if \(state\.video\.selectedFileRaw !== file\) return;\s*const records = services\.dashcamGps\.parse\(buffer\);/);
assert.match(source, /services\.dashcamGps\?\.recordAtTime\(state\.video\.gpsRecords, t\)/);
assert.match(source, /modules\.violationEditor\?\.setDateTime\?\.\(gpsRecord\)/);
assert.match(source, /gpsRecords: null/);
// 同一秒的座標（定位有效才顯示）；換檔時先隱藏
assert.match(source, /modules\.violationEditor\?\.setLocation\?\.\(gpsRecord\?\.valid \? gpsRecord : null\)/);
assert.match(source, /gpsRecords: null\s*\}\);\s*modules\.violationEditor\?\.setLocation\?\.\(null\);/);
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const { initializeVideoActions } = await import(moduleUrl);
initializeVideoActions();

assert.equal(typeof dom.fileInput.onchange, 'function');
assert.equal(typeof dom.btnClip.onclick, 'function');
assert.equal(typeof dom.btnDownloadFull.onclick, 'function');
assert.equal(typeof dom.btnThumbnail.onclick, 'function');

const { state } = window.ViolationHelper;

// 剪輯：有車牌 → 車牌_開始_結束.mp4，內部暫存檔仍為 clip.mp4
plateInputs = { 've-plate1': 'ABC', 've-plate2': '1234' };
state.video.playableBlob = {};
state.video.playableName = 'input.mp4';
state.video.selectedFileRaw = { name: 'DVR_原始檔.mp4' };
dom.startRange.value = '0';
dom.endRange.value = '125.3';
downloads.length = 0;
await dom.btnClip.onclick();
assert.deepEqual(downloads, ['ABC-1234_0000_0205.mp4']);
assert.ok(ffmpegCalls.executed.at(-1).includes('clip.mp4'));

// 剪輯：無車牌 → 原始檔名（去副檔名）_開始_結束.mp4
plateInputs = { 've-plate1': '', 've-plate2': '' };
downloads.length = 0;
await dom.btnClip.onclick();
assert.deepEqual(downloads, ['DVR_原始檔_0000_0205.mp4']);

// 完整轉檔（非 TS）：有車牌 → 車牌.mp4
plateInputs = { 've-plate1': 'XYZ', 've-plate2': '' };
state.video.selectedFileRaw = { name: 'MyVideo.mp4' };
state.video.autoMp4Blob = null;
downloads.length = 0;
await dom.btnDownloadFull.onclick();
assert.deepEqual(downloads, ['XYZ.mp4']);

// 完整轉檔（非 TS）：無車牌 → 原始檔名_converted.mp4
plateInputs = { 've-plate1': '', 've-plate2': '' };
downloads.length = 0;
await dom.btnDownloadFull.onclick();
assert.deepEqual(downloads, ['MyVideo_converted.mp4']);

// 完整轉檔（TS，已快取自動轉檔）：有/無車牌 都套用同一規則
plateInputs = { 've-plate1': 'TS9', 've-plate2': '' };
state.video.selectedFileRaw = { name: 'clip.ts' };
state.video.autoMp4Blob = {};
downloads.length = 0;
await dom.btnDownloadFull.onclick();
assert.deepEqual(downloads, ['TS9.mp4']);

plateInputs = { 've-plate1': '', 've-plate2': '' };
downloads.length = 0;
await dom.btnDownloadFull.onclick();
assert.deepEqual(downloads, ['clip_converted.mp4']);

// ---- TS 轉封裝：編碼偵測、監聽器移除、虛擬檔案清理 ----
const logHandlers = new Set();
let probeCodecLine = null; // 探測時要讓 FFmpeg 吐出的 log 行，null 表示解析不到編碼
ffmpegInstance.on = (event, handler) => { if (event === 'log') logHandlers.add(handler); };
ffmpegInstance.off = (event, handler) => { if (event === 'log') logHandlers.delete(handler); };
ffmpegInstance.exec = async (args) => {
  ffmpegCalls.executed.push([...args]);
  if (args.includes('-hide_banner') && probeCodecLine) logHandlers.forEach((h) => h({ message: probeCodecLine }));
};
enabledCalls.length = 0;
Object.assign(dom.preview, { removeAttribute() {}, load() {} });
dom.fileInfo.textContent = '';
dom.shotPreviewBox.innerHTML = '';
const remuxArgs = window.ViolationHelper.config.ffmpeg.remuxArgs;
remuxArgs.splice(0, remuxArgs.length, '-i', 'inputfile', '-c', 'copy', '-tag:v', 'hvc1', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', 'automp4.mp4');

// 上一支影片載入成功後，換成編碼不支援的 TS：必須清掉上一支影片的狀態並停用按鈕
state.video.playableBlob = { previous: true };
state.video.autoMp4Blob = { previous: true };
ffmpegCalls.deleted.length = 0;
probeCodecLine = null;
dom.fileInput.files = [{ name: 'unsupported.ts', size: 1024, arrayBuffer: async () => new ArrayBuffer(1) }];
await dom.fileInput.onchange();
assert.equal(state.video.playableBlob, null);
assert.equal(state.video.autoMp4Blob, null);
assert.equal(enabledCalls.at(-1), false);
assert.ok(!enabledCalls.includes(true));
assert.match(dom.fileInfo.textContent, /不支援的 TS 格式/);
assert.equal(logHandlers.size, 0, '偵測編碼的 log 監聽器必須移除');
assert.ok(ffmpegCalls.deleted.includes('input.ts'), '不支援時也要刪掉 FFmpeg 虛擬檔案');

// 支援的 TS（H.264）：tag 依偵測結果設定，按鈕啟用，監聽器移除
probeCodecLine = '  Stream #0:0: Video: h264 (High) ...';
ffmpegCalls.written.length = 0;
dom.fileInput.files = [{ name: 'ok.ts', size: 1024, arrayBuffer: async () => new ArrayBuffer(1) }];
await dom.fileInput.onchange();
assert.equal(remuxArgs[5], 'avc1');
assert.deepEqual(ffmpegCalls.written, ['input.ts'], 'TS 只寫入 FFmpeg 一次（探測與轉換共用）');
assert.ok(state.video.autoMp4Blob instanceof Blob);
assert.equal(enabledCalls.at(-1), true);
assert.equal(logHandlers.size, 0);

// 完整轉檔（TS，沒有快取）：重新偵測編碼，不沿用上一次的 tag
remuxArgs[5] = 'avc1';
probeCodecLine = '  Stream #0:0: Video: hevc (Main) ...';
state.video.autoMp4Blob = null;
state.video.selectedFileRaw = { name: 'again.ts', arrayBuffer: async () => new ArrayBuffer(1) };
downloads.length = 0;
await dom.btnDownloadFull.onclick();
assert.equal(remuxArgs[5], 'hvc1');
assert.deepEqual(downloads, ['again_converted.mp4']);

console.log('video actions contract passed');