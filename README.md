# 違規檢舉小幫手

專案架構、模組契約、驗證與維護方式請參閱 [doc/PROJECT_SPEC.md](doc/PROJECT_SPEC.md)。

## Chrome 擴充功能

把本網站編輯好的違規資料半自動轉貼到各縣市政府檢舉網站的 Chrome 擴充功能，已移到獨立的 repo（`violation-helper-extension`）維護。

擴充功能會直接讀取本網站違規編輯器的欄位（`#ve-plate1`、`#ve-plate2`、`#ve-violation`、`#ve-date`、`#ve-hour`、`#ve-minute`、`#ve-road`、`#ve-output`），`tests/extension-source-contract.test.mjs` 鎖住這些 id；改動時兩個 repo 要一起改。
