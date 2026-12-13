import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

globalThis.window = {
  ViolationHelper: {
    config: {}
  }
};

const moduleFileUrl = new URL('../modules/app/constants.js', import.meta.url);
const source = await readFile(moduleFileUrl, 'utf8');
const executableSource = source.replaceAll('import.meta.url', JSON.stringify(moduleFileUrl.href));
const moduleUrl = `data:text/javascript;base64,${Buffer.from(executableSource).toString('base64')}`;
const { initializeConfig } = await import(moduleUrl);
initializeConfig();

const { config } = window.ViolationHelper;
assert.deepEqual(config.storageKeys, {
  disclaimerAcceptedAt: 'user_agreed_timestamp',
  theme: 'app-theme',
  autoPlateOcrEnabled: 've_auto_ocr_enabled'
});
assert.deepEqual(config.ocrScripts, [
  { url: './onnxruntime/ort.wasm.min.js', label: '辨識執行環境' },
  { url: './plate-ocr/onnx-plate-reader.js', label: '車牌辨識模組' },
  { url: './plate-ocr/onnx-plate-detector.js', label: '車牌偵測模組' }
]);
assert.deepEqual(config.ocrAssets, {
  wasmBinary: { url: './onnxruntime/ort-wasm-simd-threaded.wasm', label: '辨識執行環境（檔案較大，請耐心等候）' },
  modelData: { url: './plate-ocr/models/cct_xs_v2_global.onnx', label: '車牌辨識模型' },
  detectorModel: { url: './plate-ocr/models/yolo-v9-t-640-license-plates-end2end.onnx', label: '車牌偵測模型' }
});
// 偵測 worker 與它載入的腳本：必須是 ocrScripts 裡的同一份檔案
assert.equal(config.detectorWorkerUrl, './plate-ocr/plate-detector-worker.js');
assert.deepEqual(config.detectorWorkerScripts, ['./onnxruntime/ort.wasm.min.js', './plate-ocr/onnx-plate-detector.js']);
for (const url of config.detectorWorkerScripts) assert.ok(config.ocrScripts.some((s) => s.url === url), url);
assert.deepEqual(config.ffmpeg.remuxArgs, [
  '-i', 'inputfile', '-c', 'copy', '-tag:v', 'hvc1', '-bsf:a', 'aac_adtstoasc',
  '-movflags', '+faststart', 'automp4.mp4'
]);
assert.match(source, /new URL\('\.\.\/\.\.\/core\/ffmpeg-core\.js', import\.meta\.url\)\.href/);
assert.match(source, /new URL\('\.\.\/\.\.\/core\/ffmpeg-core\.wasm', import\.meta\.url\)\.href/);
assert.match(source, /new URL\('\.\.\/\.\.\/ffmpeg\/worker\.js', import\.meta\.url\)\.href/);

console.log('constants contract passed');