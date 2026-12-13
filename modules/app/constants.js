export function initializeConfig() {
  const { config } = window.ViolationHelper;

  config.storageKeys = {
    disclaimerAcceptedAt: 'user_agreed_timestamp',
    theme: 'app-theme',
    autoPlateOcrEnabled: 've_auto_ocr_enabled'
  };
  // 車牌辨識：先依序執行 scripts，再下載 assets（可顯示進度）交給 OnnxPlateReader.load
  config.ocrScripts = [
    { url: './onnxruntime/ort.wasm.min.js', label: '辨識執行環境' },
    { url: './plate-ocr/onnx-plate-reader.js', label: '車牌辨識模組' },
    { url: './plate-ocr/onnx-plate-detector.js', label: '車牌偵測模組' }
  ];
  config.ocrAssets = {
    wasmBinary: { url: './onnxruntime/ort-wasm-simd-threaded.wasm', label: '辨識執行環境（檔案較大，請耐心等候）' },
    modelData: { url: './plate-ocr/models/cct_xs_v2_global.onnx', label: '車牌辨識模型' },
    detectorModel: { url: './plate-ocr/models/yolo-v9-t-640-license-plates-end2end.onnx', label: '車牌偵測模型' }
  };
  // 車牌偵測的背景執行緒與它要載入的腳本（相對網站根目錄）
  config.detectorWorkerUrl = './plate-ocr/plate-detector-worker.js';
  config.detectorWorkerScripts = ['./onnxruntime/ort.wasm.min.js', './plate-ocr/onnx-plate-detector.js'];
  config.ffmpeg = {
    coreURL: new URL('../../core/ffmpeg-core.js', import.meta.url).href,
    wasmURL: new URL('../../core/ffmpeg-core.wasm', import.meta.url).href,
    workerURL: new URL('../../ffmpeg/worker.js', import.meta.url).href,
    remuxArgs: ['-i', 'inputfile', '-c', 'copy', '-tag:v', 'hvc1', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', 'automp4.mp4']
  };
}