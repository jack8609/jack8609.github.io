# 專案體檢報告與整理計畫（2026-12-13）

範圍：網站（`index.html`、`modules/app/`、`plate-ocr/`、`dev/`、`tools/`、`tests/`）與部署設定。瀏覽器插件（`extension/`）只做概略檢查，原因見「插件」一節（後已拆到獨立 repo）。

每一項都標了位置，方便之後逐項處理；處理完就在項目前打勾並註明 commit。

## 總結

- 程式整體已經模組化（`ViolationHelper` 單一入口、每個模組有契約測試），沒有大量的死碼或註解掉的程式碼。主要問題集中在兩個「一路疊功能上去」的大檔：`snapshot-editor.js`（1604 行）與 `video-actions.js`（290 行）。
- 找到 **7 個實際會出錯的 bug**。最嚴重的兩個：車牌裁切取自「影片當下」而不是凍結的縮圖；以及整頁的 Ctrl+Z 被快照編輯器攔截。
- 最大的效率問題是**啟動時一定要等 FFmpeg（15MB wasm）載完才能選檔案**，但播放 MP4、擷取縮圖其實用不到 FFmpeg。
- 車牌辨識需要下載約 15MB 的 OpenCV，以及從 jsDelivr CDN 下載 Tesseract 的核心與語言檔。如果之後換成 ONNX 模型（見辨識計畫），這兩個都可以拿掉，同時解決準確率、下載量與外部依賴三個問題。
- 26 個測試檔裡有 4 個失敗，而且沒有 CI 會跑測試。

## 一、會出錯的 bug

✅ 全部在分支 `fix/app-bugs` 修正（e84c2be、5d63c44），附契約測試，並以合成影片在瀏覽器做了新舊版對照。

| # | 位置 | 問題 | 會發生什麼 |
| --- | --- | --- | --- |
| ✅ B1 | [snapshot-editor.js:791](../modules/app/snapshot-editor.js#L791) | 「選取車牌」從 `videoEl`（影片當下畫面）裁切，而不是從已擷取的縮圖裁切 | 擷取縮圖後若影片繼續播放或拖動過時間軸，裁出來的車牌（含貼到截圖上的放大圖與送去辨識的圖）會是另一個畫面。產生最終截圖時則正確使用凍結的縮圖，兩者不一致 |
| ✅ B2 | [snapshot-editor.js:349-356](../modules/app/snapshot-editor.js#L349-L356) | 在 `window` 上攔截所有 Ctrl+Z 並 `preventDefault` | 編輯器初始化後，在車牌欄、路段欄、輸出文字框按 Ctrl+Z，不會復原打字，反而刪掉截圖上的標註 |
| ✅ B3 | [video-actions.js:79-83](../modules/app/video-actions.js#L79-L83) | TS 編碼不支援時直接 `return`，沒有清掉上一個檔案的狀態 | 「剪輯」「下載完整轉檔」按鈕仍然可按，處理的是**上一支影片**，卻用新的車牌命名；`input.ts` 也留在 FFmpeg 記憶體裡 |
| ✅ B4 | [video-actions.js:21-39](../modules/app/video-actions.js#L21-L39) | 偵測 TS 編碼時註冊的 log 監聽器從未移除 | 每載入一支 TS 多一個永久監聽器，之後每行 FFmpeg log 都會被多跑一次 |
| ✅ B5 | [snapshot-editor.js:600-609](../modules/app/snapshot-editor.js#L600-L609) | 復原的順序固定是「文字 → 馬賽克 → 框線」，不是依操作時間 | 先畫文字再畫框，按復原會先刪掉文字而不是剛畫的框 |
| ✅ B6 | [snapshot-editor.js:584-596](../modules/app/snapshot-editor.js#L584-L596) | 每次換縮圖（`loadSnapshot` → `setupDrawingOverlay`）都新增一個 `ResizeObserver` | 擷取幾次縮圖就累積幾個監聽器，每次縮放視窗都重繪好幾次 |
| ✅ B7 | [video-actions.js:178-183](../modules/app/video-actions.js#L178-L183) | TS 完整轉檔的備用路徑沒有重新設定編碼 tag | 沿用上一次的 tag，可能用錯 tag 輸出（目前正常操作很難走到這條路徑，與 B3 一起修） |

## 二、效率

| # | 位置 | 問題 | 建議 |
| --- | --- | --- | --- |
| ✅ E1 | [bootstrap.js:37-41](../modules/app/bootstrap.js#L37-L41) | 啟動流程 `await` FFmpeg 載入完成後，才建立快照編輯器與選檔處理 | 先接上選檔、預覽、縮圖；FFmpeg 在背景載入，只在 TS 轉封裝、剪輯、轉檔時等待它。需要同步修改規格書的啟動順序 |
| ✅ E2 | [plate-ocr.js:829](../plate-ocr/plate-ocr.js#L829) | 每辨識一張就建立並銷毀一個 Tesseract worker（含載入語言檔） | 重複使用同一個 worker。若換掉 Tesseract 則不需處理 |
| ✅ E3 | [logger.js:15-18](../modules/app/logger.js#L15-L18) | 每行 log 都用 `textContent +=` 重寫整個 log 區塊，FFmpeg 轉檔時每秒數十行 | 限制保留行數，或改為附加文字節點 |
| E4 | [video-actions.js:70,131,180,193](../modules/app/video-actions.js#L70) | 整支影片先讀成 `Uint8Array` 再寫進 FFmpeg 虛擬檔案系統，幾百 MB 的 TS 會在記憶體裡有好幾份 | 評估 FFmpeg.wasm 的 `WORKERFS` 掛載（直接讀 `File`，不複製）。需實測手機瀏覽器 |
| ✅ E5 | [snapshot-editor.js:1488-1510](../modules/app/snapshot-editor.js#L1488-L1510) | 每次滑鼠移動都重算所有馬賽克區塊，每塊新建一個 canvas | 快取每塊馬賽克的結果，只在新增或縮放時重算 |
| ✅ E6 | [snapshot-editor.js:1576](../modules/app/snapshot-editor.js#L1576) | 產生的截圖以 JPEG 的 base64 dataURL 字串存在記憶體 | 改用 Blob 與 Object URL，移除時釋放 |
| ✅ E7 | [plate-ocr.js:829](../plate-ocr/plate-ocr.js#L829)、[constants.js:9-18](../modules/app/constants.js#L9-L18) | 辨識要下載 15MB 的 OpenCV；Tesseract 的 worker、核心與語言檔在執行時從 jsDelivr CDN 下載（未設定 `workerPath`/`langPath`） | 隨辨識引擎計畫一併處理 |

## 三、重複、耦合與無效程式碼

| # | 位置 | 問題 |
| --- | --- | --- |
| ✅ D1 | [video-actions.js](../modules/app/video-actions.js) | 「寫入 → 執行 → 讀出 → 刪除」的 FFmpeg 流程重複 4 次；TS 轉封裝邏輯在選檔與完整轉檔各寫一次。可抽成一個 `runFfmpeg(輸入, 參數, 輸出)` |
| ✅ D2 | [ocr-integration.js:129-141](../modules/app/ocr-integration.js#L129-L141)、[utils.js:68-73](../modules/app/utils.js#L68-L73)、[snapshot-editor.js:819](../modules/app/snapshot-editor.js#L819) | 跨模組直接用 `getElementById` 讀寫違規編輯器的欄位（`ve-plate1/2`、`ve-auto-ocr`），繞過規格書規定的公開 API；`state.ocr.isAutoEnabled` 已存在卻沒被使用。應改由 `modules.violationEditor` 提供 `getPlate()`／`setPlate()` |
| ✅ D3 | 多處 | （已移除 `#out`、`.mp3` 分支；OCR 參數隨舊引擎移除；`isLogVisible` 改為實際使用；`isDisclaimerDismissed` 屬規格書的 state 契約，保留）沒有人讀的東西：`#out` 元素、`state.ui.isLogVisible`、`state.ui.isDisclaimerDismissed`（只寫不讀）、`CONF.edgeDilateKernelSize`／`edgeDilateIterations`／`approxPolyEpsilonRatio`（未使用）、`inferInputName` 的 `.mp3` 分支 |
| ✅ D4 | [plate-ocr.js:82-84,612-700](../plate-ocr/plate-ocr.js#L655-L700) | 實驗證明較差的辨識模式（`group`、`char`、`linetyped`、`gray`）仍以開關形式保留。等辨識引擎定案後一併決定去留 |
| ✅ D5 | [dev/plate-eval.html:48-55]（換引擎後只剩 2 個 script，維持手動同步即可）(../dev/plate-eval.html#L48-L55) | 辨識引擎的 script 清單與 `constants.js` 重複，必須手動同步 |
| ✅ D6 | [index.html:26-603](../index.html#L26-L603)、[snapshot-editor.js:12-103](../modules/app/snapshot-editor.js#L12-L103) | 577 行 CSS 內嵌在 HTML；快照編輯器另外用 JS 注入 90 行 CSS，並有大量 `element.style.x = ...`。可抽成 `.css` 檔，瀏覽器也能快取 |
| ✅ D7 | [index.html:14-24](../index.html#L14-L24) | 警語的 storage key 與 30 天期限在內嵌 script 與 `constants.js`／`disclaimer.js` 各寫一份（內嵌 script 依規格必須保留，但可以註明對應關係） |
| ✅ D8 | `video-actions.js`、`snapshot-editor.js`（已完成：video-actions 縮排、`DownloadIndividually` 改名。snapshot-editor 1500 行的縮排與多餘的 IIFE 包裝刻意保留：純空白的大量變更會讓 git blame 失去作用，等之後拆分這個檔案時一併處理） | 從舊檔搬過來時的縮排殘留（多縮 4 格）、命名不一致（`DownloadIndividually`）、日期補零 helper 在三個模組各寫一份 |

## 四、測試、部署與分支

- **4 個測試失敗**（✅ 網站的 3 個已在 `fix/app-bugs` 套用 09a3804 修正：程式是刻意改的，過期的是測試）：`constants`、`timeline`、`utils`（main 上原本就壞，測試預期與程式不同步），以及插件的 `extension-schema`（欄位順序在 825bdea 調整過，測試沒更新）。`tools/validate-app-contracts.ps1` 遇到第一個失敗就停止，所以後面的測試實際上不會被跑到。
- ✅ **沒有 CI 跑測試**（已加：Windows runner 跑全部 `tests/*.test.mjs`，通過才部署）：GitHub Actions 只負責部署。測試都是純 Node，加一個 `node tests/*.test.mjs` 的步驟就能在每次 push 時擋下回歸。
- ✅ **部署上傳整個 repo**（已改為只上傳網站需要的檔案）（原本 `path: '.'`），連 `tests/`、`tools/`、`doc/`、`extension/` 都放上 GitHub Pages。不會出錯，但沒有必要。
- **分支**：`feature/plate-dataset-collector` 有 5 個 commit 尚未 push；另有一個含真實車牌的備份分支，確認不需要後要刪除。

## 五、插件（`extension/`）

✅ 2026-12-13 已拆到獨立的私人 repo `violation-helper-extension`（保留完整歷史），本 repo 移除 `extension/`，網站端以 `tests/extension-source-contract.test.mjs` 鎖住擴充功能讀取的 8 個欄位 id。插件的 schema 測試在插件分支上早已修好，拆分後 10 個測試全綠。

## 六、整理計畫

原則：每一步都是可以單獨合併的小改動，先補測試再改；行為改變的地方（例如 B5 的復原順序）會在 commit 說明裡寫清楚。

| 階段 | 內容 | 分支 | 說明 |
| --- | --- | --- | --- |
| ✅ 0 | 自動抽取樣本、建立新的開發組與保留組 | `feature/plate-dataset-collector` | 完成：開發組 143 張、保留組 30 張 |
| ✅ 1 | **辨識引擎比較**：在評估頁加入 onnxruntime-web 版的 fast-plate-ocr（車牌辨識，約 5MB），在瀏覽器內和目前流程並排比較 | 同上 | 離線初測時，fast-plate-ocr 直接讀對了台灣車牌。另外可評估 YOLO 車牌偵測模型（約 7.5MB），讓使用者不必手動框車牌 |
| ✅ 2 | 修 B1～B7，各附測試 | 從 main 開 `fix/app-bugs` | 與辨識無關，可以獨立合併 |
| ✅ 3 | 依階段 1 的結果替換辨識引擎；若替換，就移除 OpenCV、Tesseract 與 D4 的實驗分支（E2、E7 一併解決） | `feature/plate-dataset-collector` | 替換條件：在瀏覽器內實測，手動樣本與保留組都明顯勝出 |
| ✅ 4 | 效率：E1（FFmpeg 延後載入）、E3、E5、E6，評估 E4 | `perf/app` | E1 會改到規格書的啟動順序，連同規格書一起更新。E4（WORKERFS）牽涉 FFmpeg 參數與手機記憶體，需要實機測試，暫緩 |
| ✅ 5 | 結構整理：D1、D2、D3、D5～D8，修正 3 個失敗的測試，加 CI 測試步驟，部署時只上傳網站需要的檔案 | `refactor/...` | 放在最後，避免和前面的功能改動互相衝突 |

`plate-ocr.js` 的整理（D3 裡的 OCR 參數、D4）刻意排在階段 3 之後：如果引擎被換掉，這些程式碼會整段移除，先整理是白工。

✅ 階段 3 已完成：引擎換成 ONNX（使用者 2026-12-13 決定），舊引擎整段移除，E2、E7、D4 與 D3 中的 OCR 參數一併消失。
