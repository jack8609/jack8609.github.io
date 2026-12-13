export function initializeOcrIntegration() {
  const { config, modules, services, state, utils } = window.ViolationHelper;
  const { toast } = utils;

  function fmtBytes(bytes) {
    if (!bytes && bytes !== 0) return '未知大小';
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function getOcrProgressPanel() {
    let panel = document.getElementById('plate-ocr-progress-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'plate-ocr-progress-panel';
      panel.innerHTML = `
        <div class="label"></div>
        <progress max="100" value="0"></progress>
        <div class="detail"></div>
      `;
      document.body.appendChild(panel);
    }
    return panel;
  }

  function updateOcrProgressPanel(labelText, loaded, total) {
    const panel = getOcrProgressPanel();
    panel.querySelector('.label').textContent = labelText;
    const progressEl = panel.querySelector('progress');
    const detailEl = panel.querySelector('.detail');
    if (total > 0) {
      progressEl.removeAttribute('indeterminate');
      progressEl.value = Math.min(100, Math.round((loaded / total) * 100));
      detailEl.textContent = `${fmtBytes(loaded)} / ${fmtBytes(total)}`;
    } else {
      progressEl.removeAttribute('value');
      detailEl.textContent = `已下載 ${fmtBytes(loaded)}（檔案大小未知）`;
    }
  }

  function removeOcrProgressPanel() {
    const panel = document.getElementById('plate-ocr-progress-panel');
    if (panel) panel.remove();
  }

  async function fetchWithProgress(url, label, type) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`下載失敗：${url}（HTTP ${response.status}）`);
    const total = Number(response.headers.get('content-length')) || 0;
    if (!response.body || !response.body.getReader) {
      updateOcrProgressPanel(label, 0, 0);
      return new Blob([await response.arrayBuffer()], { type });
    }
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      updateOcrProgressPanel(label, received, total);
    }
    return new Blob(chunks, { type });
  }

  function execScriptBlob(blob) {
    return new Promise((resolve, reject) => {
      const blobUrl = URL.createObjectURL(blob);
      const script = document.createElement('script');
      script.src = blobUrl;
      script.onload = () => {
        URL.revokeObjectURL(blobUrl);
        resolve();
      };
      script.onerror = () => {
        URL.revokeObjectURL(blobUrl);
        reject(new Error(`腳本執行失敗：${blobUrl}`));
      };
      document.head.appendChild(script);
    });
  }

  // 已執行過的引擎腳本：引擎以 const 宣告全域名稱，重複執行會出錯（例如下載失敗後重試時要跳過）
  const executedScripts = new Set();

  function enginesReady() {
    return typeof OnnxPlateReader !== 'undefined' && OnnxPlateReader.isReady()
      && typeof OnnxPlateDetector !== 'undefined' && OnnxPlateDetector.isReady();
  }

  function loadPlateOcrLibs() {
    if (enginesReady()) return Promise.resolve();
    if (state.ocr.libsPromise) return state.ocr.libsPromise;
    state.ocr.libsPromise = (async () => {
      try {
        const assetEntries = Object.entries(config.ocrAssets || {});
        const totalSteps = config.ocrScripts.length + assetEntries.length;
        let step = 0;
        const stageLabelOf = (label) => `正在載入車牌辨識引擎 (${++step}/${totalSteps})：${label}`;
        for (const { url, label } of config.ocrScripts) {
          const stageLabel = stageLabelOf(label);
          if (executedScripts.has(url)) continue;
          updateOcrProgressPanel(stageLabel, 0, 0);
          await execScriptBlob(await fetchWithProgress(url, stageLabel, 'application/javascript'));
          executedScripts.add(url);
        }
        // wasm 與模型由這裡下載（顯示進度），再以位元組交給引擎，引擎不會再自行下載
        const assets = {};
        for (const [key, { url, label }] of assetEntries) {
          const stageLabel = stageLabelOf(label);
          updateOcrProgressPanel(stageLabel, 0, 0);
          assets[key] = await (await fetchWithProgress(url, stageLabel, 'application/octet-stream')).arrayBuffer();
        }
        updateOcrProgressPanel('正在初始化車牌辨識引擎…', 0, 0);
        const { detectorModel, ...readerAssets } = assets;
        await OnnxPlateReader.load({ baseUrl: document.baseURI, ...readerAssets });
        await OnnxPlateDetector.load({ baseUrl: document.baseURI, wasmBinary: assets.wasmBinary, modelData: detectorModel });
        startDetectorWorker(assets.wasmBinary, detectorModel);
        removeOcrProgressPanel();
        toast('車牌辨識引擎已就緒');
      } catch (error) {
        removeOcrProgressPanel();
        console.error('車牌辨識引擎載入失敗：', error);
        toast('車牌辨識引擎載入失敗，請檢查網路連線');
        state.ocr.libsPromise = null;
        throw error;
      }
    })();
    return state.ocr.libsPromise;
  }

  // 通知其他模組（例如 ?collect=1 的樣本收集模式）這張裁切的辨識結果；
  // canvas 用來對應是哪一張裁切。失敗或略過時也要通知（帶 error），避免對方一直等待。
  function notifyOcrResult(detail) {
    window.dispatchEvent?.(new CustomEvent('vh:plate-ocr-result', { detail }));
  }

  async function triggerAutoPlateOCR(canvas) {
    if (state.ocr.isBusy) {
      toast('上一次車牌辨識尚未完成，請稍候');
      notifyOcrResult({ canvas, error: 'busy' });
      return;
    }
    state.ocr.isBusy = true;
    try {
      toast('辨識車牌中...');
      await loadPlateOcrLibs();
      // 直接傳 canvas，不需先轉成 PNG
      const result = await OnnxPlateReader.runPipeline(canvas);
      const filled = !!modules.violationEditor?.setPlate?.(result.left, result.right);
      notifyOcrResult({ canvas, left: result.left || '', right: result.right || '', rawText: result.rawText || '' });
      toast(filled ? `車牌辨識完成：${result.left || ''}-${result.right || ''}（請核對）` : '車牌辨識結果空白，請手動輸入');
    } catch (error) {
      console.error('車牌自動辨識失敗：', error);
      toast('車牌辨識失敗，請手動輸入');
      notifyOcrResult({ canvas, error: error?.message || String(error) });
    } finally {
      state.ocr.isBusy = false;
    }
  }

  // 在整張縮圖中找出所有候選車牌（原圖像素），每個框附上 crop：加上留白後、送去辨識的裁切範圍
  // （對齊手動裁切的習慣，見 OnnxPlateDetector.CONFIG.margin），以及 previewCrop：截圖上車牌小圖用的較緊範圍。
  // 先偵測整張並以 onPartial(boxes) 回報，再切塊找遠處小車牌；最後回傳全部（整張的框物件不變，新框接在後面）。
  // isCancelled() 回傳 true（例如已換縮圖）就不做切塊。
  // onProgress({ stage, done, total })：stage 為 'full'（偵測整張）或 'tiles'（切塊，done/total 塊），供顯示進度。
  // 一次只跑一張：同一個推論 session 不能同時執行，連續擷取縮圖時依序排隊。
  let detectQueue = Promise.resolve();

  // 偵測優先在背景執行緒（plate-ocr/plate-detector-worker.js）跑，主頁面不卡頓；
  // worker 無法啟動或執行失敗時，退回主執行緒（主頁面仍載入偵測模型當備援）。
  let detectorWorker = null;   // Promise<Worker | null>
  let workerRequestSeq = 0;
  function startDetectorWorker(wasmBinary, modelData) {
    if (detectorWorker || typeof Worker !== 'function' || typeof createImageBitmap !== 'function') return;
    detectorWorker = new Promise((resolve) => {
      let worker;
      try {
        worker = new Worker(new URL(config.detectorWorkerUrl, document.baseURI));
      } catch (error) {
        console.warn('車牌偵測背景執行緒無法啟動，改在主執行緒偵測：', error);
        resolve(null);
        return;
      }
      const onInit = ({ data }) => {
        if (data.type !== 'ready' && data.type !== 'init-error') return;
        worker.removeEventListener('message', onInit);
        if (data.type === 'ready') { resolve(worker); return; }
        console.warn('車牌偵測背景執行緒初始化失敗，改在主執行緒偵測：', data.message);
        worker.terminate();
        resolve(null);
      };
      worker.addEventListener('message', onInit);
      worker.addEventListener('error', (event) => {
        console.warn('車牌偵測背景執行緒錯誤，改在主執行緒偵測：', event.message);
        worker.terminate();
        resolve(null);
      }, { once: true });
      // wasm 與模型以複本傳入（主執行緒的引擎仍在使用）
      worker.postMessage({
        type: 'init',
        scripts: config.detectorWorkerScripts.map((url) => new URL(url, document.baseURI).href),
        baseUrl: document.baseURI,
        wasmBinary,
        modelData
      });
    });
  }

  // 在 worker 中偵測；流程與 detectOnMainThread 相同（先整張、再切塊），回報方式也相同
  async function detectInWorker(worker, image, { onPartial, isCancelled, onProgress, withCrop }) {
    const id = ++workerRequestSeq;
    const bitmap = await createImageBitmap(image);
    return new Promise((resolve, reject) => {
      let boxes = null;
      const finish = (fn, value) => { worker.removeEventListener('message', onMessage); fn(value); };
      const cancelIfNeeded = () => {
        if (!isCancelled()) return false;
        worker.postMessage({ type: 'cancel', id });
        finish(resolve, boxes || []);
        return true;
      };
      function onMessage({ data }) {
        if (data.id !== id) return;
        if (data.type === 'progress') {
          if (!cancelIfNeeded()) onProgress?.({ stage: data.stage, done: data.done, total: data.total });
        } else if (data.type === 'partial') {
          boxes = withCrop(data.boxes);
          if (!cancelIfNeeded()) onPartial?.([...boxes]);
        } else if (data.type === 'done') {
          finish(resolve, [...(boxes || []), ...withCrop(data.added)]);
        } else if (data.type === 'error') {
          finish(reject, new Error(data.message));
        }
      }
      worker.addEventListener('message', onMessage);
      worker.postMessage({ type: 'detect', id, bitmap }, [bitmap]);
    });
  }
  // 推論在主執行緒上連續執行時瀏覽器沒機會重繪，進度與候選框會到最後才一起出現；
  // 每個步驟之間讓出一次（等下一個畫面），進度和手動操作才跟得上。
  const yieldToBrowser = () => new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(resolve, 0));
    else setTimeout(resolve, 0);
  });
  function detectPlates(image, { onPartial = null, isCancelled = () => false, onProgress = null } = {}) {
    const run = detectQueue.then(async () => {
      await loadPlateOcrLibs();
      const width = image.naturalWidth || image.width;
      const height = image.naturalHeight || image.height;
      const { cropRectWithMargin, CONFIG } = OnnxPlateDetector;
      const withCrop = (boxes) => boxes.map((box) => Object.assign(box, {
        crop: cropRectWithMargin(box, width, height),
        previewCrop: cropRectWithMargin(box, width, height, CONFIG.previewMargin)
      }));
      const worker = await detectorWorker;
      if (worker) {
        try {
          return await detectInWorker(worker, image, { onPartial, isCancelled, onProgress, withCrop });
        } catch (error) {
          console.warn('背景執行緒偵測失敗，改在主執行緒偵測：', error);
        }
      }
      onProgress?.({ stage: 'full', done: 0, total: 1 });
      await yieldToBrowser();
      const boxes = withCrop(await OnnxPlateDetector.detect(image));
      if (isCancelled()) return boxes;
      onPartial?.([...boxes]);
      onProgress?.({ stage: 'tiles', done: 0, total: OnnxPlateDetector.tileRects(width, height).length });
      await yieldToBrowser();
      const added = withCrop(await OnnxPlateDetector.detectTiles(image, boxes, {
        isCancelled,
        onTile: async (done, total) => {
          if (isCancelled()) return;
          onProgress?.({ stage: 'tiles', done, total });
          await yieldToBrowser();
        }
      }));
      return [...boxes, ...added];
    });
    detectQueue = run.catch(() => {});
    return run;
  }

  services.ocr = { load: loadPlateOcrLibs, recognize: triggerAutoPlateOCR, detect: detectPlates };
}