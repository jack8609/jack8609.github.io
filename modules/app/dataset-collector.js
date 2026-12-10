/* =========================================================================
 * 車牌樣本收集模式（開發者工具，僅在網址帶 ?collect=1 時啟用）
 *
 * 流程：快照編輯器裁切車牌 → 發出 vh:plate-cropped 事件 → 本模組暫存
 *       無損 PNG → 使用者確認車牌號碼 → 寫入使用者選定的本機資料夾。
 * OCR 完成時 ocr-integration 會發出 vh:plate-ocr-result，若對應同一張裁切
 * （以 canvas 參照比對），就一併記錄當時的辨識結果，供日後評估準確率。
 *
 * 儲存：File System Access API（Chrome / Edge）。資料夾授權（directory
 * handle）存在 IndexedDB，重新開啟頁面後只需再允許一次。
 * 輸出：<車牌>_<yyyyMMdd-HHmmss>_<序號>.png 與 manifest.jsonl（每張一行）。
 * ========================================================================= */

export const PLATE_CROPPED_EVENT = 'vh:plate-cropped';
export const PLATE_OCR_RESULT_EVENT = 'vh:plate-ocr-result';
export const MANIFEST_FILE_NAME = 'manifest.jsonl';

const IDB_NAME = 'vh-dataset-collector';
const IDB_STORE = 'handles';
const IDB_KEY = 'directory';
const PANEL_ID = 'dataset-collector-panel';
// 按下存入時若 OCR 還在跑，最多等待這麼久再存（之後 ocr 記為 null）
const OCR_WAIT_TIMEOUT_MS = 30000;
const STYLE_ID = 'dataset-collector-styles';

export function isCollectModeRequested(search) {
  return new URLSearchParams(search || '').get('collect') === '1';
}

export function isFileSystemAccessSupported(win) {
  return typeof win?.showDirectoryPicker === 'function';
}

// 車牌號碼正規化：轉大寫、移除空白與非英數字元（保留連字號）。
// 合法格式為「2~4 英數字 - 2~4 英數字」，不合法回傳 null。
export function normalizePlateLabel(raw) {
  const cleaned = String(raw || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
  return /^[A-Z0-9]{2,4}-[A-Z0-9]{2,4}$/.test(cleaned) ? cleaned : null;
}

function pad(n, width = 2) {
  return String(n).padStart(width, '0');
}

function formatFileTimestamp(date) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-`
    + `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

// 本機時區的 ISO 8601 字串（含時差），例如 2026-12-10T15:30:12+08:00
export function formatLocalIsoTimestamp(date) {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function buildSampleFileName(label, date, sequence) {
  return `${label}_${formatFileTimestamp(date)}_${pad(sequence)}.png`;
}

// ocr：null 代表沒有執行 OCR；空字串代表執行了但沒有讀到任何字元。
export function buildManifestEntry({ file, label, ocr, source, time, crop, videoSize, savedAt }) {
  return {
    file,
    label,
    ocr: typeof ocr === 'string' ? ocr : null,
    source: source || null,
    time: typeof time === 'number' && Number.isFinite(time) ? Math.round(time * 1000) / 1000 : null,
    crop: crop || null,
    videoSize: videoSize || null,
    savedAt: formatLocalIsoTimestamp(savedAt)
  };
}

// ---- IndexedDB：保存資料夾授權 ---------------------------------------------
function openHandleDb(idb) {
  return new Promise((resolve, reject) => {
    const request = idb.open(IDB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(IDB_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function idbRequest(idb, mode, action) {
  const db = await openHandleDb(idb);
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, mode);
      const request = action(tx.objectStore(IDB_STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

function createHandleStore(idb) {
  if (!idb) {
    return { load: async () => null, save: async () => {} };
  }
  return {
    load: () => idbRequest(idb, 'readonly', (store) => store.get(IDB_KEY)).catch(() => null),
    save: (handle) => idbRequest(idb, 'readwrite', (store) => store.put(handle, IDB_KEY))
  };
}

// ---- 檔案寫入 -----------------------------------------------------------------
async function fileExists(directory, name) {
  try {
    await directory.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

async function writeBlobFile(directory, name, blob) {
  const handle = await directory.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(blob);
  } finally {
    await writable.close();
  }
}

async function appendManifestLine(directory, entry) {
  const handle = await directory.getFileHandle(MANIFEST_FILE_NAME, { create: true });
  const existing = await handle.getFile();
  const writable = await handle.createWritable({ keepExistingData: true });
  try {
    await writable.seek(existing.size);
    await writable.write(`${JSON.stringify(entry)}\n`);
  } finally {
    await writable.close();
  }
}

/**
 * 建立收集器核心（不含 UI），方便單獨測試。
 * @param {Object} deps
 * @param {Object} deps.win           具備 showDirectoryPicker 的 window
 * @param {Object} deps.handleStore   { load(), save(handle) }
 * @param {Function} deps.now         () => Date
 */
export function createDatasetCollector({ win, handleStore, now = () => new Date() }) {
  let directory = null;
  let permission = 'none';   // 'none' | 'prompt' | 'granted'
  let sequence = 0;
  let savedCount = 0;

  async function checkPermission(handle, request) {
    const options = { mode: 'readwrite' };
    if (typeof handle.queryPermission === 'function') {
      const state = await handle.queryPermission(options);
      if (state === 'granted') return 'granted';
    }
    if (request && typeof handle.requestPermission === 'function') {
      const state = await handle.requestPermission(options);
      return state === 'granted' ? 'granted' : 'prompt';
    }
    return 'prompt';
  }

  return {
    isSupported: () => isFileSystemAccessSupported(win),
    getStatus: () => ({
      folderName: directory ? directory.name : null,
      permission,
      savedCount
    }),

    // 頁面載入時呼叫：還原上次選過的資料夾（不會跳出授權視窗）
    async restore() {
      const handle = await handleStore.load();
      if (!handle) return;
      directory = handle;
      permission = await checkPermission(handle, false).catch(() => 'prompt');
    },

    // 必須由使用者點擊觸發（瀏覽器規定）
    async pickFolder() {
      const handle = await win.showDirectoryPicker({ id: 'plate-dataset', mode: 'readwrite' });
      directory = handle;
      permission = await checkPermission(handle, true);
      await handleStore.save(handle);
    },

    // 必須由使用者點擊觸發（瀏覽器規定）
    async requestPermission() {
      if (!directory) throw new Error('尚未選擇資料夾');
      permission = await checkPermission(directory, true);
      return permission;
    },

    /**
     * @param {Object} sample { blob, label, ocr, source, time, crop, videoSize }
     * @returns {Promise<{file:string, entry:Object}>}
     */
    async save(sample) {
      if (!directory) throw new Error('尚未選擇資料夾');
      if (permission !== 'granted') throw new Error('資料夾尚未授權寫入');
      const label = normalizePlateLabel(sample.label);
      if (!label) throw new Error('車牌號碼格式不正確（例：ABC-1234）');
      if (!sample.blob) throw new Error('沒有可儲存的裁切圖');

      const savedAt = now();
      let file;
      do {
        sequence += 1;
        file = buildSampleFileName(label, savedAt, sequence);
      } while (await fileExists(directory, file));

      try {
        await writeBlobFile(directory, file, sample.blob);
      } catch (error) {
        permission = 'prompt';
        throw error;
      }

      const entry = buildManifestEntry({ ...sample, file, label, savedAt });
      try {
        await appendManifestLine(directory, entry);
      } catch (error) {
        throw new Error(`圖片已存為 ${file}，但寫入 ${MANIFEST_FILE_NAME} 失敗：${error.message}`);
      }
      savedCount += 1;
      return { file, entry };
    }
  };
}

// ---- UI --------------------------------------------------------------------
function injectStyles(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    #${PANEL_ID} {
      position: fixed; right: 16px; bottom: 16px; z-index: 9998; width: 280px;
      background: var(--panel); color: var(--fg); border: 1px solid var(--accent-color);
      border-radius: 8px; padding: 10px 12px; font-size: 13px;
      box-shadow: 0 4px 16px rgba(0,0,0,0.35);
      display: flex; flex-direction: column; gap: 8px;
    }
    #${PANEL_ID} .dc-title { font-weight: 600; display: flex; justify-content: space-between; }
    #${PANEL_ID} .dc-muted { color: var(--muted-fg); font-size: 12px; word-break: break-all; }
    #${PANEL_ID} .dc-preview { max-width: 100%; max-height: 90px; align-self: center;
      border: 1px solid var(--border); image-rendering: pixelated; }
    #${PANEL_ID} .dc-row { display: flex; gap: 6px; align-items: center; }
    #${PANEL_ID} input[type="text"] { flex: 1; min-width: 0; text-transform: uppercase;
      font-family: ui-monospace, Consolas, monospace; font-size: 15px; padding: 4px 6px; }
    #${PANEL_ID} button { cursor: pointer; }
    #${PANEL_ID} button:disabled { cursor: not-allowed; opacity: 0.5; }
    #${PANEL_ID} .dc-message { font-size: 12px; min-height: 1em; }
    #${PANEL_ID} .dc-message.error { color: #ff6b6b; }
  `;
  doc.head.appendChild(style);
}

function el(doc, tag, props = {}, children = []) {
  const node = doc.createElement(tag);
  Object.assign(node, props);
  for (const child of children) node.append(child);
  return node;
}

export function initializeDatasetCollector({ win = window, doc = document } = {}) {
  const helper = win.ViolationHelper;
  const { utils, state, services } = helper;

  const collector = createDatasetCollector({
    win,
    handleStore: createHandleStore(win.indexedDB)
  });
  services.datasetCollector = collector;

  injectStyles(doc);

  const folderText = el(doc, 'div', { className: 'dc-muted' });
  const folderButton = el(doc, 'button', { type: 'button' });
  const previewImg = el(doc, 'img', { className: 'dc-preview', alt: '待存車牌裁切圖', hidden: true });
  const labelInput = el(doc, 'input', {
    type: 'text', placeholder: 'ABC-1234', maxLength: 9, autocomplete: 'off', spellcheck: false
  });
  labelInput.setAttribute('aria-label', '樣本車牌號碼');
  const saveButton = el(doc, 'button', { type: 'button', textContent: '存入' });
  const skipButton = el(doc, 'button', { type: 'button', textContent: '略過' });
  const ocrText = el(doc, 'div', { className: 'dc-muted' });
  const countText = el(doc, 'span', { className: 'dc-muted' });
  const message = el(doc, 'div', { className: 'dc-message' });
  message.setAttribute('role', 'status');

  const panel = el(doc, 'section', { id: PANEL_ID }, [
    el(doc, 'div', { className: 'dc-title' }, [el(doc, 'span', { textContent: '車牌樣本收集' }), countText]),
    el(doc, 'a', {
      className: 'dc-muted', href: './dev/plate-eval.html', target: '_blank', rel: 'noopener',
      textContent: '開啟批次評估頁面 ↗'
    }),
    el(doc, 'div', { className: 'dc-row' }, [folderText, folderButton]),
    previewImg,
    ocrText,
    el(doc, 'div', { className: 'dc-row' }, [labelInput, saveButton, skipButton]),
    message
  ]);
  panel.setAttribute('aria-label', '車牌樣本收集');
  doc.body.appendChild(panel);

  // 目前等待確認的一張裁切
  let pending = null;
  // 正在存檔（可能在等 OCR）的那一張；等待期間使用者可能已經裁切了新的一張
  let saving = null;
  let labelEditedByUser = false;
  // 上一張存入的號碼與來源影片：同一段影片通常會連續裁切同一台車，下一張直接沿用
  let lastSaved = null;
  let busy = false;

  function setMessage(text, isError = false) {
    message.textContent = text;
    message.classList.toggle('error', isError);
  }

  function render() {
    const supported = collector.isSupported();
    const { folderName, permission, savedCount } = collector.getStatus();
    countText.textContent = `已存 ${savedCount} 張`;

    if (!supported) {
      folderText.textContent = '此功能需要 Chrome 或 Edge（File System Access API）';
      folderButton.hidden = true;
    } else if (!folderName) {
      folderText.textContent = '尚未選擇儲存資料夾';
      folderButton.hidden = false;
      folderButton.textContent = '選擇資料夾';
    } else if (permission !== 'granted') {
      folderText.textContent = `📁 ${folderName}（需要重新允許寫入）`;
      folderButton.hidden = false;
      folderButton.textContent = '允許';
    } else {
      folderText.textContent = `📁 ${folderName}`;
      folderButton.hidden = false;
      folderButton.textContent = '更換';
    }

    previewImg.hidden = !pending;
    if (!pending) {
      ocrText.textContent = '用「選取車牌」工具裁切後，在此確認號碼並存入';
    } else if (pending.ocrError) {
      ocrText.textContent = `辨識結果：（辨識失敗：${pending.ocrError === 'busy' ? '上一次辨識尚未完成' : pending.ocrError}）`;
    } else if (pending.ocr === null) {
      ocrText.textContent = pending.ocrExpected ? '辨識結果：辨識中…' : '辨識結果：（未開啟自動辨識）';
    } else {
      ocrText.textContent = `辨識結果：${pending.ocr || '（空白）'}`;
    }
    const ready = supported && !!folderName && permission === 'granted';
    saveButton.disabled = busy || !pending || !ready;
    skipButton.disabled = busy || !pending;
    labelInput.disabled = !pending;
  }

  function clearPending() {
    if (pending?.previewUrl) URL.revokeObjectURL(pending.previewUrl);
    pending = null;
    previewImg.removeAttribute('src');
    labelInput.value = '';
    labelEditedByUser = false;
  }

  folderButton.addEventListener('click', async () => {
    try {
      const { folderName, permission } = collector.getStatus();
      if (folderName && permission !== 'granted') {
        await collector.requestPermission();
      } else {
        await collector.pickFolder();
      }
      setMessage('');
    } catch (error) {
      if (error?.name !== 'AbortError') setMessage(`資料夾設定失敗：${error.message}`, true);
    }
    render();
  });

  labelInput.addEventListener('input', () => { labelEditedByUser = true; });
  labelInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !saveButton.disabled) {
      event.preventDefault();
      saveButton.click();
    }
  });

  skipButton.addEventListener('click', () => {
    clearPending();
    setMessage('已略過這張');
    render();
  });

  saveButton.addEventListener('click', async () => {
    if (!pending) return;
    const label = normalizePlateLabel(labelInput.value);
    if (!label) {
      setMessage('車牌號碼格式不正確（例：ABC-1234）', true);
      labelInput.focus();
      return;
    }
    busy = true;
    render();
    const current = pending;
    saving = current;
    try {
      if (current.ocrExpected && current.ocr === null && !current.ocrError) {
        setMessage('等待辨識結果…');
        await Promise.race([
          current.ocrSettled,
          new Promise((resolve) => setTimeout(resolve, OCR_WAIT_TIMEOUT_MS))
        ]);
      }
      const blob = await current.blobPromise;
      const { file } = await collector.save({ ...current.meta, blob, label, ocr: current.ocr });
      lastSaved = { label, source: current.meta.source };
      // 等待 OCR 期間若已經裁切了新的一張，不要把新的那張清掉
      if (pending === current) clearPending();
      setMessage(`已存入 ${file}`);
    } catch (error) {
      setMessage(error.message, true);
    } finally {
      saving = null;
      busy = false;
      render();
    }
  });

  win.addEventListener(PLATE_CROPPED_EVENT, (event) => {
    const { canvas, crop, videoSize, time } = event.detail || {};
    if (!canvas) return;
    clearPending();
    // 立即轉成無損 PNG，避免之後影片畫面變動
    const blobPromise = new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('裁切圖轉檔失敗'))), 'image/png');
    });
    pending = {
      canvas,
      blobPromise,
      previewUrl: null,
      ocr: null,
      // 快照編輯器在勾選「自動辨識車牌」時才會觸發 OCR
      ocrExpected: !!doc.getElementById('ve-auto-ocr')?.checked,
      ocrError: null,
      ocrSettled: null,
      resolveOcr: null,
      meta: { source: state.video.selectedFileRaw?.name || null, time, crop, videoSize }
    };
    const current = pending;
    current.ocrSettled = new Promise((resolve) => { current.resolveOcr = resolve; });
    blobPromise.then((blob) => {
      if (pending !== current) return;
      current.previewUrl = URL.createObjectURL(blob);
      previewImg.src = current.previewUrl;
    }).catch((error) => setMessage(error.message, true));

    const sameVideo = lastSaved && lastSaved.source === current.meta.source;
    labelInput.value = sameVideo ? lastSaved.label : (utils.getPlateFromInputs() || '');
    // 沿用的號碼是使用者確認過的，OCR 結果不得覆蓋
    labelEditedByUser = !!sameVideo;
    setMessage('');
    render();
    labelInput.focus();
    // 全選：同一台車直接按 Enter，換車直接打字覆蓋
    labelInput.select();
  });

  win.addEventListener(PLATE_OCR_RESULT_EVENT, (event) => {
    const { canvas, left, right, error } = event.detail || {};
    const target = [pending, saving].find((item) => item && item.canvas === canvas);
    if (!target) return;
    if (error) {
      target.ocrError = error;
    } else {
      target.ocr = left || right ? `${left || ''}-${right || ''}` : '';
    }
    target.resolveOcr();
    if (target !== pending) return;
    if (!labelEditedByUser) labelInput.value = utils.getPlateFromInputs() || target.ocr || '';
    render();
  });

  render();
  collector.restore().then(render).catch(() => render());
  return collector;
}
