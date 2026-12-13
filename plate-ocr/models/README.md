# 車牌辨識模型

| 檔案 | 來源 | 大小 |
| --- | --- | --- |
| `cct_xs_v2_global.onnx` | [fast-plate-ocr](https://github.com/ankandrew/fast-plate-ocr) 的 `cct-xs-v2-global-model`（release `arg-plates`） | 3.3MB |
| `yolo-v9-t-640-license-plates-end2end.onnx` | [open-image-models](https://github.com/ankandrew/open-image-models) 的 `yolo-v9-t-640-license-plate-end2end`（車牌偵測，已內建 NMS） | 7.5MB |

- 未修改，原樣轉載。
- fast-plate-ocr 的程式碼為 MIT 授權（Copyright (c) 2024 ankandrew）。截至 2026-12-13，模型權重本身未另行標示授權，也沒有非商業或禁止轉載的條款；若原作者日後另有規定，以其規定為準。
- open-image-models 為 MIT 授權（Copyright (c) 2024 ankandrew），偵測模型由該套件發布、未修改。
- 輸入輸出規格與前處理見 `../onnx-plate-reader.js`（辨識）與 `../onnx-plate-detector.js`（偵測）。
