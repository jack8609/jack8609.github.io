# 車牌辨識改進筆記

車牌辨識（`plate-ocr/`）改進工作的現況、評估方法與後續方向。程式架構與相容性規則見 [PROJECT_SPEC.md](PROJECT_SPEC.md)；這份文件記錄的是「為什麼這樣做」以及「做過哪些實驗」。

> 樣本含車牌與時間地點，屬於敏感資料，一律放在 repo 以外的資料夾。本文件、測試與程式註解中不得出現真實車牌，範例一律使用虛構號碼。

## 現況（2026-12-13）

**辨識引擎已由「OpenCV 四角偵測＋Tesseract」換成 ONNX 模型（fast-plate-ocr `cct-xs-v2`）**，在瀏覽器內以 onnxruntime-web 執行。OpenCV、Tesseract、`plate-ocr.js`、四角偵測器都已移除。比較數據見「ONNX 引擎比較」；「新流程：情境 D」以下各節是舊引擎的歷史紀錄。

## 工作流程

1. **收集樣本**：主頁網址加 `?collect=1`，用「選取車牌」裁切後確認號碼並存入。樣本寫進使用者選擇的本機資料夾（PNG ＋ `manifest.jsonl`）。同一段影片的下一張會自動帶入上一張的號碼。
2. **分組**：以「車」為單位分成開發組與保留組（`tools/plate-eval/split-dataset.mjs`）。只在開發組上診斷與調整；保留組只在一輪調整結束後跑一次，用來確認改善不是只對開發組有效。**保留組一旦被拿來檢視失敗樣本或調整參數，就失去保留組的意義，必須換一批新的車。**
3. **評估**：`dev/plate-eval.html`（手動）或 `tools/plate-eval/run-eval.mjs`（headless 自動化），新舊比較用 `tools/plate-eval/compare.mjs`。評估頁參數：`?model=xs|s`、`?exclude=IO`、`?format=0`。
4. **診斷**：`run-eval.mjs --shots <前綴> --only-wrong` 把錯誤樣本的各處理階段（四角偵測、透視校正、二值化、切割、送進 Tesseract 的圖）截圖，逐張分類失敗原因後再決定要改什麼。

### 自動化評估的環境

```powershell
# 1. 在 repo 根目錄啟動伺服器
python -m http.server 5500 --bind 127.0.0.1

# 2. playwright-core 裝在 repo 以外（只需一次）
npm i playwright-core --prefix <工具資料夾>

# 3. 跑評估（Git Bash 語法）
PLAYWRIGHT_DIR=<工具資料夾> node tools/plate-eval/run-eval.mjs --folder <樣本資料夾>/dev --out new.json
PLAYWRIGHT_DIR=<工具資料夾> node tools/plate-eval/run-eval.mjs --folder <樣本資料夾>/dev --out old.json --query "?charseg=0"
node tools/plate-eval/compare.mjs old.json new.json
```

`s` 模型只用於比較，不在 repo 內：從 fast-plate-ocr 的 release 下載 `cct_s_v2_global.onnx` 放到 `plate-ocr/models/` 即可用 `?model=s`。

## 自動抽取樣本（2026-12-13 起）

手動裁切太耗人力（幾十張就難以專心），改用離線工具從已知車牌的影片自動抽樣本。工具在 `tools/plate-dataset-auto/`，Python 虛擬環境放在 repo 的 `.venv/`（已列入 `.gitignore`）：

```powershell
python -m venv .venv
.venv/Scripts/python -m pip install opencv-python-headless onnxruntime numpy open-image-models fast-plate-ocr
.venv/Scripts/python tools/plate-dataset-auto/extract_plates.py --src <影片資料夾> --out <輸出資料夾> --margins <手動樣本資料夾>
.venv/Scripts/python tools/plate-dataset-auto/review.py html --dir <輸出資料夾> --labels <要人工檢查的車>
.venv/Scripts/python tools/plate-dataset-auto/review.py apply --dir <輸出資料夾> --rejected <rejected.txt>
```

- 答案取自資料夾名或檔名（`AAA-0000/` 或 `AAA_0000.mp4` 這類格式），無法解析的來源（例如一個資料夾裡有多台車）略過。
- 偵測：open-image-models 的 YOLOv9 車牌偵測器（`yolo-v9-t-640`，約 7.5MB ONNX）。
- 判斷哪個框是目標車：相鄰取樣格的框串成軌跡，軌跡中 fast-plate-ocr 有一次讀數與答案差 ≤1 碼（或兩次差 ≤2 碼），整條軌跡都收。這樣 OCR 讀錯或讀不到的難樣本也會進來。
- 每台車依框的大小分層挑 20 張，讀對與讀錯交錯挑，同一來源相隔至少 0.4 秒。
- 裁切留白：在手動樣本上跑偵測器，取得手動框相對車牌框的四邊留白分布，隨機套用並加 ±15% 抖動，模仿使用者手動框。

決定與理由：

- **venv 放 repo 內**：使用者希望專案相關的東西集中在同一資料夾，以 `.gitignore` 排除。
- **這些 Python 工具只用來產生資料與評估**。替換辨識引擎時必須能在 GitHub Pages 的瀏覽器內執行（onnxruntime-web 等），成績以瀏覽器內實測為準。
- **偏差**：自動樣本是靠 fast-plate-ocr「至少讀對過一次」挑出來的，用它比較 fast-plate-ocr 與其他引擎時會偏袒 fast-plate-ocr。比較引擎時以手動樣本為主，自動樣本分開列。另外自動樣本的框來自偵測器，比手動框更貼齊車牌，四角偵測可能比實際使用時容易。
- **只收影片來源**：資料夾裡的 png/jpg 多是加過紅框標註、或貼了車牌放大圖的成品截圖，跟實際從原始畫面裁切不同（`--include-images` 可改回）。
- **挑樣本的門檻**：框高 ≥ 30px，且不貼畫面邊緣。依據是第一批的人工檢查：保留組被剔除的 35 張中，框高 30px 以下的全被剔除，剔除者框高中位數 45px，保留者 81px。
- **第一批結果（2026-12-13）**：抽出 249 張；剔除圖片來源 36 張、Claude 檢查開發組剔除 5 張（讀不出來或車牌被切掉）、使用者檢查保留組剔除 35 張。最後開發組 143 張（13 台車）、保留組 30 張（6 台車）。開發組框到的都是正確的車。
- **保留組**：選從未進過樣本集的車。開發組的總覽圖由 Claude 檢查；保留組只由使用者用 `review.py html` 產生的網頁剔除錯誤樣本，Claude 不看保留組的個別圖片。

## 自動偵測車牌（2026-12-13 起，分支 feature/auto-plate-detect）

目標：擷取縮圖後自動標出所有候選車牌，使用者點選目標，以該框加留白走原本的裁切與辨識流程；手動拉框照樣可用。

### 階段 1：偵測引擎

`plate-ocr/onnx-plate-detector.js`（一般 script，宣告 `const OnnxPlateDetector`），以 onnxruntime-web 執行 open-image-models 的 `yolo-v9-t-640-license-plate-end2end`（7.5MB，MIT，與「自動抽取樣本」用的是同一個模型）。

- 前處理照 `open_image_models/detection/core/yolo_v9/preprocess.py`：等比縮放到長邊 640（INTER_LINEAR、允許放大），補灰色 114，補邊 top/left = round(d − 0.1)；RGB、除以 255、NCHW。尺寸計算用四捨六入五成雙（Python `round`）。
- 後處理照 `postprocess.py`：座標減浮點數 dw/dh 再除以縮放比；模型已內建 NMS。差異：保留浮點座標並夾在畫面內（Python 版最後以 `int()` 截斷、不夾）。
- 縮放沿用 `onnx-plate-reader.js` 的 JS 雙線性實作（與 OpenCV 同公式），偵測引擎自帶一份，不依賴辨識引擎。
- 純函式 `letterboxParams`、`letterboxToTensor`、`parseDetections`、`cropRectWithMargin` 的契約測試見 `tests/onnx-plate-detector-contract.test.mjs`；letterbox 的期望值逐一以 Python 版核對過。

**Python 與瀏覽器一致性**（`tools/plate-eval/detect_reference.py` 對 `run-detect-eval.mjs`，`compare-detect.mjs` 比對）：

| 畫面 | 框數（分數 ≥ 0.1） | 座標最大差 | 分數最大差 |
| --- | --- | --- | --- |
| 還原的整張畫面 49 張（2560×1440、1920×1080，整數倍縮小） | 91 對 91，全部配對 | 0.00 px | 0.0000 |
| 同一批抽 10 張縮成寬 1700（非整數倍縮放） | 17 對 18（多一個接近 0.1 門檻的低分框） | 0.12 px | 0.0037 |

整數倍縮小時雙線性權重剛好是 0 或 0.5，兩邊逐位元相同；非整數倍時差在定點數捨入，可忽略。headless Edge 每張約 440 ms（2560×1440，單執行緒 wasm）。

### 評估資料：還原整張畫面

`tools/plate-eval/restore_fullframes.py`：手動樣本 manifest 每筆有影片檔名、擷取秒數與手動框。依序讀畫格（不用時間跳轉），在擷取秒數前後 1 秒內挑「手動框範圍」與樣本 PNG 最接近的畫格存成整張 PNG（輸出在 repo 以外）。49 張全部還原，最佳畫格的均方差 1～3（解碼器差異），次佳多在數百以上；有一個來源的時間軸差約 0.9 秒，靠像素比對才找對。

## ONNX 引擎比較（2026-12-13）

`plate-ocr/onnx-plate-reader.js`：以 onnxruntime-web 在瀏覽器執行 fast-plate-ocr 的全球車牌模型，介面與 `PlateOCR.runPipeline` 相同（回傳 `left`、`right`、`rawText`）。評估頁 `?engine=onnx[&model=xs|s][&exclude=IO][&format=0]`。

- 前處理：RGB、128×64、不保持長寬比；縮放在 JS 內以 OpenCV INTER_LINEAR 相同的公式實作，瀏覽器與 Python 結果一致（手動組 Python 43、瀏覽器 44，差異來自定點數捨入）。
- 分組：模型不輸出分隔線，依英數交界切分（`splitTaiwanPlate`）。
- 7 碼格式限制：自由解碼得到 7 碼時，前 3 碼只從英文、後 4 碼只從數字中取機率最高者（`decodeWithTaiwanFormat`）。6 碼格式太多種，不限制。
- 解碼時排除 I、O：在開發組沒有影響，預設不排除。

整串完全正確（瀏覽器內，headless Edge）：

| 資料組 | Tesseract 流程 | ONNX xs | ONNX s | ONNX xs＋7 碼格式限制 |
| --- | --- | --- | --- | --- |
| 手動 49 張（13 台車） | 20 | 44 | 41 | **44** |
| 早期測試圖 10 張 | 7 | 9 | 10 | **10** |
| 自動開發組 143 張（13 台車） | 71 | 114 | 110 | **117** |
| 自動保留組 30 張（6 台車，只跑一次） | 7 | — | — | **22** |
| 每張耗時 | 約 360 ms | 約 22 ms | 約 120 ms | 約 22 ms |

- xs（3.3MB）比 s（5.3MB）小、快，整體也較準，選 xs。
- 自動樣本是靠 fast-plate-ocr「讀對過」挑出來的，對它有利；不受此影響的手動樣本上一樣是 44 比 20。
- xs 剩下的錯誤多為形近字（M→W、E→F、S→B）與多讀一碼，前處理難以補救。
- 下載量：onnxruntime-web 的 wasm 14.8MB＋模型 3.3MB；若完全取代，可移除 OpenCV（15MB）與執行時從 CDN 下載的 Tesseract。

## 舊引擎成績（2026-12-11，已被取代）

整串完全正確的張數，括號內為平均字元正確率。樣本為 13 台車、49 張使用者手動裁切的行車記錄器截圖，另加 10 張早期測試圖。

| 資料組 | 舊流程（情境 A/B/C） | 新流程（情境 D 優先） |
| --- | --- | --- |
| 開發組 34 張（8 台車，用來調整） | 14（63.4%） | 17（70.2%） |
| 保留組 15 張（5 台車，調整期間未檢視） | 1（45.7%） | 3（58.1%） |
| 早期測試圖 10 張 | 2（75.2%） | 7（94.0%） |

每張耗時約 0.31 秒 → 0.38 秒。

**保留組已在 2026-12-11 的總結時被逐張檢視過，下一輪調整必須另外收集新的車作為保留組。**

## 失敗原因診斷（舊流程，開發組 20 張失敗）

| 原因 | 約略張數 |
| --- | --- |
| 車牌中間的分隔圓點落在垂直投影的取樣列內，兩組字之間永遠找不到空隙，被迫整串辨識 | 9 |
| 四角偵測框到背景（偵測器從不回報失敗），或車牌外框殘留，二值化後出現大片黑塊 | 8 |
| 太模糊或太小，人眼也難以辨認 | 5 |
| 黑白極性判斷錯誤 | 1 |
| 切割正確但 Tesseract 讀錯（M→H、N→K、0→3 等） | 5 |

## 新流程：情境 D 字元定位切割

在透視校正與 CLAHE 之後、原本的群組切割之前執行（`CONF.charSegEnabled`）：

1. Otsu 二值化後做連通區塊分析，黑白兩種極性 × 是否侵蝕一次都試。
2. `selectCharacterRow`：保留高度相近、垂直中心對齊的一排區塊當作字元（5～8 碼），外框、黑塊、螺絲孔、貼紙被排除。
3. 分組依據優先順序：分隔圓點 → 明顯最寬的間隙 → 依格式（7 碼為 3-4）。
4. `inferMissingCharacters`：依新式車牌 3 英 + 4 數，推算兩端漏抓的字元位置；該位置的筆畫量需達既有字元中位數的一半才採用，避免誤補舊式 6 碼車牌。
5. 只把字元外框內的像素重繪到白底黑字，縮放到 5 種字高（22～34px）各做一次整行辨識，字數正確的結果逐位投票。
6. `correctGroupType`：依每組多數字元判斷英文或數字，替換形近字（數字組 Z→2、S→5、B→8、D/Q→0…；英文組 8→B、5→S、2→Z、0→D…）。
7. 找不到可信的字元列時，退回原本的情境 C/A/B。

### 參數調整過程（開發組，整串完全正確）

| 改動 | 結果 |
| --- | --- |
| 第一版（各組分開辨識、字不縮放） | 8／34（比舊流程 14 差） |
| 字高縮放到 28px | 12 |
| 整行辨識後依已知字數分組 | 13 |
| 字元高度下限 0.3 → 0.15、高寬比下限 0.9 → 0.5（兩者需同時放寬：透視校正固定拉成 440×140，約 3.1:1，實際車牌約 2.4:1，字被橫向拉寬；四角框偏大時字變矮） | 15 |
| 推算漏抓字元 | 16 |
| 英數混淆校正 | 16（有一張改善、一張因分組錯誤被改壞） |
| 5 種字高投票 | 17 |

### 試過但沒有效的做法

- 逐字辨識（PSM 10）：2～5 張，明顯更差。
- 送灰階裁切圖取代重繪的黑白字：2～8 張，明顯更差。
- 整行辨識後依推定的英數類型，以專屬白名單重讀各組：沒有改善。
- 侵蝕 2～3 次：找到字元列的張數增加，但新增的都是模糊到讀不出來的圖，正確數沒有增加。
- 投票用的字高組合之間只差 1 張，屬於雜訊，不要再在同一批樣本上細調。

## 已知問題與下一步（舊引擎時期，保留供參考）

1. **字元列中間的字漏抓**（保留組與早期測試圖中反覆出現，例如 3 英字母中間的一碼沒被找到，結果少一碼）。`inferMissingCharacters` 只補兩端。可考慮依字距找出「間距約為兩倍字距」的位置補中間。需要新的保留組驗證。
2. **模糊與小尺寸**：前處理已救不回來。
3. **Tesseract 對車牌字型的上限**：切得乾淨的字仍會 9→2、0→3。若要大幅提升，下一步是在評估頁加入「辨識引擎切換」，實測以下兩個可在瀏覽器以 onnxruntime-web 執行的免費方案，與目前流程並排比較：
   - **fast-plate-ocr**：專門辨識已裁切車牌的 ONNX 模型。授權（2026-12-13 查證）：程式碼為 MIT；預訓練模型權重在 README、Release 頁與文件網站上都沒有標示授權，也沒有非商業或轉載限制的文字（先前筆記寫的「資料集 CC-BY-NC-ND」查無出處，已更正）。實測結果見「ONNX 引擎比較」。
   - **PaddleOCR PP-OCRv5**：通用場景文字辨識，對照片文字遠強於 Tesseract；Apache 2.0；有官方瀏覽器 SDK `@paddleocr/paddleocr-js` 與社群套件 `ppu-paddle-ocr`。模型較大（數 MB 到十幾 MB）。
   - 不建議雲端車牌辨識 API：需上傳圖片（隱私），且公開的 GitHub Pages 無法安全保存 API 金鑰。
