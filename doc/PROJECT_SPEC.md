# 違規檢舉小幫手專案規格書

## 目的

這是一個純前端、在瀏覽器本機完成影片處理的違規檢舉輔助工具。它提供影片預覽、TS 容器重封裝、剪輯、完整轉檔、縮圖、Canvas 編輯、車牌 OCR，以及違規資料文字產生。

主要入口是 [index.html](../index.html)。應用程式程式碼位於 [modules/app](../modules/app)，由 [modules/app/bootstrap.js](../modules/app/bootstrap.js) 唯一組裝。

## 執行環境

- 以支援 ESM、WebAssembly、Canvas 與 Service Worker 的現代瀏覽器執行。
- 請從 HTTP server 開啟，不要直接以 `file:` URL 載入。開發時可使用：

```powershell
py -m http.server 4173 --bind 127.0.0.1
```

- FFmpeg、ONNX Runtime 與車牌辨識模型都在使用者本機下載與執行；沒有後端服務，也不從外部 CDN 載入。

## 不可違反的架構規則

### 唯一共享入口

跨模組資料與行為只能由 `window.ViolationHelper` 存取：

```js
{
  dom: {},
  config: {},
  state: { ui: {}, video: {}, ffmpeg: {}, ocr: {} },
  services: {},
  modules: {},
  utils: {}
}
```

不得新增 `window.App`、`window.state`、未命名 window 欄位或第二個全域單例。模組內可有私有閉包狀態，但其他模組不可讀取它。

### 不可修改的外部資產

下列檔案與目錄是既有引擎或資料來源，除非需求明確，不能搬移、重新命名或重新封裝：

- `ffmpeg/`
- `core/`
- `onnxruntime/`（onnxruntime-web 1.31.1 的 wasm 版，版本見 `onnxruntime/VERSION`）
- `plate-ocr/models/`（fast-plate-ocr 的預訓練模型，來源與授權見該資料夾的 README）
- `coi-serviceworker.min.js`

違規項目下拉選單的初始化邏輯已合併進 `violation-editor.js`（見下方模組清單），不再有獨立的 `violation_list.js`/`window.initViolationDropdowns`。資料本身放在兩個位置的 `violation-items.txt`（見「違規項目資料檔」一節），`violation-editor.js` 建立 `#city-select` 與 `#ve-violation` 後會非同步抓取並合併這兩份清單。

`index.html` head 的一般 script 會在初始繪製前讀取警語保存時間並隱藏 overlay。它不是 ESM，必須保留其位置與行為。

## 啟動流程

[modules/app/bootstrap.js](../modules/app/bootstrap.js) 的 `bootstrap()` 是唯一啟動點，順序不可任意調換：

1. `getViolationHelper()` 建立 DOM 快取與跨模組 state。
2. 初始化 config、utils、logger、disclaimer、theme、OCR service。
3. 建立違規編輯器，再註冊 timeline service。若網址帶 `?collect=1`，接著初始化樣本收集模式（`dataset-collector.js`）。
4. 安裝 rail 的 `ResizeObserver`。
5. 載入 FFmpeg service 入口，並在背景開始載入核心（`services.ffmpeg.start()` 不等待）。
6. 建立私有 EditorLite API，註冊影片操作 handlers。
7. 以兩個 animation frame 重繪時間軸選取色帶。

這個順序處理了下列依賴：

- `logger` 需要 `utils`。
- 違規編輯器與快照編輯器需要 `services.ocr`。
- `utils.resetClipUI()` 需要 `services.timeline` 在實際影片操作前完成註冊。
- `video-actions` 需要 `services.ffmpeg` 已註冊、timeline 與 EditorLite API；FFmpeg 核心不必已載入：選檔、預覽、擷取縮圖不需要它，TS 轉封裝、剪輯、完整轉檔在使用前 `await services.ffmpeg.ready()`。

## 模組清單

| 模組 | 匯出或公開 API | 擁有責任 |
| --- | --- | --- |
| `state.js` | `getViolationHelper()` | 建立唯一共享物件、一次性固定 DOM 快取、跨模組 state 初值。 |
| `constants.js` | `initializeConfig()` | storage key、車牌辨識的 script 與資源 URL（`ocrScripts`、`ocrAssets`）、FFmpeg URL 與可變 `remuxArgs`。 |
| `utils.js` | `registerUtils()` | 時間格式、URL 釋放、下載、檔名推斷、檔案轉位元組、按鈕與剪輯 UI 重設。 |
| `logger.js` | `initializeLogger()` | Log 面板、`log`、`errlog`、toast、Log 複製。 |
| `disclaimer.js` | `initializeDisclaimer()` | 警語捲動解鎖、接受後淡出、30 天保存。 |
| `theme.js` | `initializeTheme()` | 保存或系統主題判定、切換、`data-theme` 與標籤同步。 |
| `ocr-integration.js` | `initializeOcrIntegration()`，`services.ocr` | 辨識引擎 script、wasm 與模型的串流下載與進度、引擎初始化與執行、車牌回填與 busy 保護。 |
| `violation-editor.js` | `initializeViolationEditor(root)`，`modules.violationEditor` | 違規表單、輸出句、複製、OCR toggle 保存與預熱、違規項目下拉清單（抓取＋合併兩個 `violation-items.txt`）。 |
| `ffmpeg-service.js` | `initializeFfmpegService()`，`services.ffmpeg` | ESM 入口、SW 等待、FFmpeg 實例、核心載入、log/progress 轉送。 |
| `timeline.js` | `initializeTimeline()`，`services.timeline` | metadata、播放時間、雙滑桿、預覽跳轉與選取色帶。 |
| `snapshot-editor.js` | `createSnapshotEditor()`，`modules.editorLite` | EditorLite 所有 Canvas、繪圖、裁切、產圖與清單私有狀態。 |
| `video-actions.js` | `initializeVideoActions()` | 選檔、TS 重封裝、剪輯、完整轉檔、縮圖與 EditorLite 協調。 |
| `dataset-collector.js` | `initializeDatasetCollector()`、`isCollectModeRequested()`，`services.datasetCollector`（僅 `?collect=1`） | 開發者用的車牌樣本收集：監聽裁切與 OCR 事件、確認號碼、以 File System Access API 寫入 PNG 與 `manifest.jsonl`、IndexedDB 保存資料夾授權。另匯出純函式供契約測試使用。 |
| `bootstrap.js` | `bootstrap()` | 唯一組裝、依賴順序與頁面層級協調。 |

## 共享契約

### `state`

- `state.ui`: `theme`、`isLogVisible`、`isDisclaimerDismissed`。
- `state.video`: 原始檔、可預覽 Blob、TS 自動轉封裝 Blob、Object URL、最後縮圖 URL。
- `state.ffmpeg`: `ctor`、`instance`、`isReady`、`error`。
- `state.ocr`: `libsPromise`、`isBusy`、`isAutoEnabled`。

### `services`

```js
services.ocr.load();                      // 載入辨識與偵測引擎（勾選「自動辨識車牌」時）
services.ocr.recognize(canvas);
services.ocr.detect(image, { onPartial, isCancelled });  // 整張縮圖找候選車牌：[{ x1, y1, x2, y2, score, crop: { x, y, w, h } }]；
                                          // 先以 onPartial 回報整張偵測，再切 2×2 區塊補遠處小車牌；依序排隊執行

services.ffmpeg.start();                  // 開始載入，重複呼叫只載入一次，失敗不拋出（記在 state.ffmpeg.error）
const ffmpeg = await services.ffmpeg.ready();  // 等載入完成並回傳實例；失敗時拋出
services.ffmpeg.instance;                 // 尚未就緒時為 null

services.timeline.updateSelectionBar();
services.timeline.clampAndPreview(which);
services.timeline.resetClipUI(duration);
```

影片操作只能經由 `services.ffmpeg.ready()` 取得的實例操作虛擬檔案與執行命令。快照編輯器只可以呼叫 `services.ocr.recognize(canvas)` 與 `services.ocr.detect(image)`；除此之外，它只能透過下方「跨模組事件」對外通知，不得直接呼叫其他 service。

`services.datasetCollector` 只在 `?collect=1` 時存在，其他模組不得依賴它。

### `modules`

```js
modules.violationEditor.init(root);
modules.violationEditor.getPlate();            // 'ABC-1234'、只有一段時回傳該段、空白時 ''
modules.violationEditor.setPlate(left, right); // 各段最多 4 碼、空字串的段落不動，回傳是否有填入

modules.editorLite.init(host, { videoEl, snapshotURL, time });
modules.editorLite.loadSnapshot(url, { time });
modules.editorLite.isReady();
```

### `utils`

```js
utils.log(...messages);
utils.errlog(...messages);
utils.fmt(seconds);
utils.toast(message);
utils.revokeURL(url);
utils.setActionsEnabled(enabled);
utils.resetClipUI(duration);
utils.triggerDownloadFromBlob(blob, filename);
utils.inferInputName(filename);
utils.fileToUint8Array(fileOrBlob);
```

只有兩個以上模組需要的 helper 才加入 `utils`；單一模組使用的 helper 保持私有。

違規編輯器的 `#ve-plate1`、`#ve-plate2`、`#ve-violation`、`#ve-date`、`#ve-hour`、`#ve-minute`、`#ve-road`、`#ve-output` 是 Chrome 擴充功能（獨立 repo `violation-helper-extension`）直接讀取的欄位，不得改名或移除；契約測試見 `tests/extension-source-contract.test.mjs`。

車牌欄位與「自動辨識車牌」開關屬於違規編輯器：其他模組讀寫車牌只能透過 `modules.violationEditor`（`utils.getPlateFromInputs()` 也是轉呼叫它），是否自動辨識讀 `state.ocr.isAutoEnabled`，不得直接查 `#ve-*` 元素。

## 關鍵相容性條件

### OCR

- 辨識引擎為 `plate-ocr/onnx-plate-reader.js`（一般 script，宣告 `const OnnxPlateReader`），以 onnxruntime-web 執行 fast-plate-ocr 的 `cct-xs-v2` 模型，辨識「已裁切」的車牌。
- 載入順序（`ocr-integration.js`）：依序執行 `config.ocrScripts`（`ort.wasm.min.js` → `onnx-plate-reader.js` → `onnx-plate-detector.js`），再以串流下載 `config.ocrAssets`（wasm、辨識模型、偵測模型 `detectorModel`，顯示進度），最後 `OnnxPlateReader.load({ baseUrl, wasmBinary, modelData })` 與 `OnnxPlateDetector.load({ baseUrl, wasmBinary, modelData: detectorModel })`。引擎不會再自行下載這些檔案。已執行過的腳本以 URL 記在閉包，重試時跳過。
- 偵測引擎 `plate-ocr/onnx-plate-detector.js`（一般 script，宣告 `const OnnxPlateDetector`）：open-image-models 的 YOLOv9 車牌偵測模型，在整張縮圖中找出所有車牌。前處理照 Python 原始碼（letterbox 640、補灰 114），契約測試見 `tests/onnx-plate-detector-contract.test.mjs`；門檻與留白的依據見 [PLATE_OCR_NOTES.md](PLATE_OCR_NOTES.md)。
- 候選車牌（`snapshot-editor.js`）：擷取縮圖後若 `state.ocr.isAutoEnabled` 就呼叫 `services.ocr.detect`，以 DOM 元素（`#plateCandidateLayer`）疊在縮圖上，只在「選取車牌」工具顯示；整張偵測的候選先顯示，切塊找到的候選隨後接在後面編號（已顯示的候選不換位置、不改編號）；點一下候選即以其 `crop` 走 `confirmCropArea()`（同樣發出 `vh:plate-cropped` 並觸發辨識），拖曳照舊手動裁切。候選不得畫進任何 canvas（不會進入最終截圖或標註），換縮圖時清除並丟棄過期結果。
- 載入後必須使用裸識別字，禁止 `window.OnnxPlateReader`（`const` 不會建立 `window` 屬性）：

```js
if (typeof OnnxPlateReader !== 'undefined' && OnnxPlateReader.isReady()) {
  const { left, right } = await OnnxPlateReader.runPipeline(canvas);
}
```

- 腳本以 `const` 宣告全域名稱，不可重複執行；`ocr-integration.js` 在引擎已存在時跳過腳本，只重試下載與初始化。
- 辨識流程：RGB 縮放成 128×64（JS 內實作，與 OpenCV INTER_LINEAR 相同公式）→ 推論 → 每個位置取機率最高的字元；得到 7 碼時限定「前 3 碼英文、後 4 碼數字」重新解碼；依英數交界切成左右兩組。純函式（`resizeBilinearRGB`、`decodePlateOutput`、`decodeWithTaiwanFormat`、`splitTaiwanPlate`）的契約測試見 `tests/onnx-plate-reader-contract.test.mjs`。
- 調整辨識前後，必須用批次評估頁面比較準確率（`dev/plate-eval.html`，參數 `?model=xs|s`、`?exclude=IO`、`?format=0`）。評估流程、歷次實驗結果與後續方向見 [PLATE_OCR_NOTES.md](PLATE_OCR_NOTES.md)。

### FFmpeg

- FFmpeg URL 必須由 `new URL(..., import.meta.url)` 在 `constants.js` 建立。
- `config.ffmpeg.remuxArgs` 是影片流程可修改的工作陣列；不要將它改成每次重建或移到 service 私有狀態。
- 不得變更剪輯、重封裝與完整轉檔的 FFmpeg 參數、輸出名稱或輸出格式，除非需求明確。

### EditorLite 與影片

- Canvas 幾何、圖層、文字、馬賽克、裁切與產圖清單都必須留在 `snapshot-editor.js` 閉包。
- `video-actions.js` 只使用 EditorLite 的三個公開方法，不得讀取 Canvas 私有狀態。
- 替換縮圖時，已初始化的 editor 必須使用 `loadSnapshot(url)`，不要重建 editor。

### 違規項目資料檔（`violation-items.txt`）

- 兩個位置都會被 `violation-editor.js` 非同步抓取、合併：跟隨程式碼的 `modules/app/violation-items.txt`（隨版本控管、視為官方預設基準清單）與專案 root 的 `violation-items.txt`（與 `index.html` 同目錄，供之後不改程式碼即可自行新增/調整項目）。
- 合併策略：以 `modules/app/` 那份為基底，root 那份逐項「附加」；同一縣市底下文字完全相同的項目自動跳過，不會出現重複選項。
- 檔案格式：`# 縣市名稱` 開新分類，其後每行一個違規項目文字（不需要引號或逗號）；空白行忽略；分類標題底下若沒有任何項目就不會成立，因此可以安心把純文字說明也用 `#` 開頭寫在檔案裡。
- `通用` 是特殊分類：所有縣市的下拉選單都會自動聯集「通用＋該縣市專屬項目」；`通用` 本身也可以直接被選取。
- 讀取相容 UTF-8（含 BOM）與 Big5 編碼、CRLF/LF/CR 換行，解析失敗或抓不到檔案時視為空清單，不會讓整個違規編輯器掛掉。

### 跨模組事件

發出端只負責 `window.dispatchEvent(new CustomEvent(...))`，不得知道誰在接收；沒有接收者時不得影響原有功能。

| 事件 | 發出端 | `detail` | 時機 |
| --- | --- | --- | --- |
| `vh:plate-cropped` | `snapshot-editor.js` | `{ canvas, crop: { x, y, w, h }, videoSize: [w, h], time }`，座標為影片原始像素；裁切、尺寸與時間都取自已擷取的縮圖（`time` 為擷取當下的影片秒數），不是即時影片畫面 | 「選取車牌」裁切完成，**必須在觸發 OCR 之前**發出 |
| `vh:plate-ocr-result` | `ocr-integration.js` | 成功：`{ canvas, left, right, rawText }`；失敗或忙碌略過：`{ canvas, error }` | 每次 `services.ocr.recognize(canvas)` 結束都必須發出一次 |

`canvas` 是同一個物件參照，接收端以它對應是哪一張裁切。

### 樣本收集模式（`?collect=1`）

- 開發者工具，網址不帶 `?collect=1` 時不得出現任何 UI 或監聽器。
- 只支援 File System Access API（Chrome / Edge）；不支援時面板顯示提示，不提供其他儲存方式。
- 輸出到使用者選擇的本機資料夾：`<車牌>_<yyyyMMdd-HHmmss>_<序號>.png`（從裁切 canvas 直接輸出的無損 PNG）與 `manifest.jsonl`（每張一行：`file`、`label`、`ocr`、`source`、`time`、`crop`、`videoSize`、`savedAt`）。
- `manifest.jsonl` 的 `ocr`：`null` 表示沒有執行 OCR（或失敗、逾時），`""` 表示執行了但沒有讀到字元。
- 樣本含車牌與時間地點資訊，屬敏感資料：不得寫入或提交到本 repo（公開的 GitHub Pages）。

### 批次評估頁面（`dev/plate-eval.html`）

- 開發者工具，收集面板有連結。以 `<input webkitdirectory>` 讀取樣本資料夾（唯讀，任何瀏覽器皆可），對每張圖執行 `OnnxPlateReader.runPipeline`，與正確答案比對。
- 正確答案優先取 `manifest.jsonl` 的 `label`，沒有 manifest 時取自檔名（`parseLabelFromFileName`）；只讀資料夾第一層。
- 辨識引擎以一般 `<script>` 依 `config.ocrScripts` 相同順序載入，使用裸識別字 `OnnxPlateReader`；wasm 與模型由 onnxruntime 依 `baseUrl` 自行下載。頁面只量測，不得修改辨識流程本身。
- 準確率計算放在 `dev/plate-eval-metrics.js`（純函式，契約測試 `tests/plate-eval-metrics-contract.test.mjs`）：整串完全正確率、字元正確率（1 − 編輯距離 / 答案長度，不計連字號）、依裁切寬度／解碼方式／車牌分組、可對齊時的錯字配對。
- 結果可下載為 JSON；`window.__plateEvalReport` 提供給自動化測試讀取。

## 驗證

執行所有語法、契約與 CRLF 相容 diff 檢查：

```powershell
& .\tools\validate-app-contracts.ps1
```

單一模組驗證：

```powershell
& .\tools\validate-app-module.ps1 `
  -ModulePath .\modules\app\<module>.js `
  -TestPath .\tests\<module>-contract.test.mjs
```

`validate-app-module.ps1` 會以 UTF-8 暫存 `.mjs` 檔交給 Node 做 syntax check。不要改回 `Get-Content | node --check`，因為 Windows PowerShell 5 管線可能破壞中文字串。

每次變更後應執行對應單元契約、完整聚合驗證與人工功能驗證。瀏覽器 Console 與功能驗證由人工進行。

## 維護流程

### 新增模組

1. 確定責任只屬於一個清楚的功能邊界。
2. 若需要跨模組資料或行為，先擴充既有 `ViolationHelper` 契約；不要建立新全域。
3. 在 `modules/app/` 建立 ESM，僅 export 一個初始化函式或明確 factory。
4. 先新增 `<module>-contract.test.mjs`，再在 `bootstrap.js` 依依賴順序匯入和啟動。
5. 將測試加入 `tools/validate-app-contracts.ps1`。
6. 對新檔、bootstrap、HTML 執行診斷與全量驗證，再做人工驗證。

### 移除模組

1. 先搜尋它的 import、`services`、`modules`、`utils` 與測試引用。
2. 由 `bootstrap.js` 移除 import 與啟動呼叫。
3. 移除公開契約欄位與該模組測試、聚合驗證清單項目。
4. 確認沒有其他模組從已移除欄位取得閉包資料。
5. 執行全量驗證與人工回歸。

### 修改既有功能

1. 從本表找出功能擁有模組；不要在 `index.html` 加回業務程式。
2. 先擴充或調整該模組契約測試，讓它能否證新行為。
3. 維持既有 DOM id、使用者文案、外部資產路徑、FFmpeg 參數與公開 API，除非需求明確要求改變。
4. 若涉及 OCR、FFmpeg、EditorLite、違規下拉資料或啟動順序，先重讀本規格的關鍵相容性條件。

## 目錄導覽

```text
index.html                 Page shell and single bootstrap script
css/app.css                Page styles (moved out of index.html)
css/snapshot-editor.css    EditorLite styles (previously injected by snapshot-editor.js)
modules/app/               Application ESM modules
modules/app/violation-items.txt
                           Baseline violation dropdown list (bundled with code)
violation-items.txt        Project-root violation dropdown list (beside index.html)
ffmpeg/, core/             FFmpeg wrapper and WebAssembly runtime
plate-ocr/, onnxruntime/   Plate recognition engine, ONNX model and runtime
dev/                       Developer tools (plate OCR batch evaluation page)
tests/                     Per-module Node contract tests
tools/                     PowerShell syntax and aggregate validators
tools/plate-eval/          Headless plate OCR evaluation, comparison and dataset split scripts
doc/PROJECT_SPEC.md        This handover specification
doc/PLATE_OCR_NOTES.md     Plate OCR improvement notes, evaluation results and next steps
```