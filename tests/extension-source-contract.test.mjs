import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Chrome 擴充功能（獨立 repo：violation-helper-extension）直接從本網站頁面讀取這些欄位
// （其 extension/lib/site-context.js）。改名或移除會讓擴充功能失效，必須兩邊一起改。
const EXTENSION_SOURCE_FIELD_IDS = [
  've-plate1', 've-plate2', 've-violation', 've-date', 've-hour', 've-minute', 've-road', 've-output'
];

const source = await readFile(new URL('../modules/app/violation-editor.js', import.meta.url), 'utf8');
for (const id of EXTENSION_SOURCE_FIELD_IDS) {
  assert.match(source, new RegExp(`id="${id}"`), `違規編輯器必須保留擴充功能讀取的欄位 #${id}`);
}

console.log('extension source contract passed');
