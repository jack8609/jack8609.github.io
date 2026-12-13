// 依「車牌」（而非依張）把樣本資料夾分成開發組與保留組，複製到輸出資料夾，原資料夾不會被修改。
// 同一台車的多張截圖彼此相似，必須整台車分在同一組，保留組才有意義。
// 用法：node tools/plate-eval/split-dataset.mjs --src <樣本資料夾> --out <輸出資料夾> --holdout <車牌,車牌,...>
// 輸出：<out>/dev 與 <out>/holdout，各自附上篩選後的 manifest.jsonl。
// 保留組的車牌清單屬於私人資料，請勿寫進本 repo。
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1];
if (!args.src || !args.out || !args.holdout) {
  console.error('用法：node tools/plate-eval/split-dataset.mjs --src <dir> --out <dir> --holdout <PLATE,PLATE,...>');
  process.exit(1);
}
const holdout = new Set(args.holdout.split(',').map((p) => p.trim().toUpperCase()).filter(Boolean));
const rows = (await readFile(join(args.src, 'manifest.jsonl'), 'utf8'))
  .split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));

const groups = { dev: [], holdout: [] };
for (const row of rows) groups[holdout.has(row.label) ? 'holdout' : 'dev'].push(row);
for (const [name, items] of Object.entries(groups)) {
  const dir = join(args.out, name);
  await mkdir(dir, { recursive: true });
  for (const row of items) await copyFile(join(args.src, row.file), join(dir, row.file));
  await writeFile(join(dir, 'manifest.jsonl'), items.map((row) => JSON.stringify(row)).join('\n') + '\n');
  console.log(`${name}: ${items.length} 張，${new Set(items.map((r) => r.label)).size} 台車`);
}
const unknown = [...holdout].filter((plate) => !rows.some((r) => r.label === plate));
if (unknown.length) console.log(`警告：保留組清單中找不到這些車牌：${unknown.join(', ')}`);
