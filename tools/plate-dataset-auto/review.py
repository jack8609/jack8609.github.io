"""自動抽出的樣本的人工檢查工具。

兩種輸出：
  montage：把裁切圖拼成編號格子的總覽圖（PNG），一次檢查幾十張。
  html   ：產生本機檢查網頁，點縮圖標記「剔除」，最後下載 rejected.txt。
套用剔除清單：apply 會把清單中的檔案移到 <dir>/rejected/ 並從 manifest.jsonl 移除。

用法（repo 根目錄）：
  .venv/Scripts/python tools/plate-dataset-auto/review.py montage --dir <樣本資料夾> --out <總覽圖資料夾> [--labels A,B] [--exclude A,B]
  .venv/Scripts/python tools/plate-dataset-auto/review.py html --dir <樣本資料夾> [--labels A,B] [--exclude A,B]
  .venv/Scripts/python tools/plate-dataset-auto/review.py apply --dir <樣本資料夾> --rejected <rejected.txt>

輸出含真實車牌，所有路徑都應在 repo 以外。
"""
from __future__ import annotations

import argparse
import html
import json
import shutil
from pathlib import Path

import cv2
import numpy as np

CELL_W, CELL_H, COLS = 240, 120, 6


def load_rows(folder: Path, labels: str | None, exclude: str | None):
    rows = [json.loads(line) for line in (folder / 'manifest.jsonl').read_text(encoding='utf-8').splitlines() if line.strip()]
    if labels:
        keep = {x.strip().upper() for x in labels.split(',')}
        rows = [r for r in rows if r['label'] in keep]
    if exclude:
        drop = {x.strip().upper() for x in exclude.split(',')}
        rows = [r for r in rows if r['label'] not in drop]
    return rows


def montage(args):
    rows = load_rows(args.dir, args.labels, args.exclude)
    args.out.mkdir(parents=True, exist_ok=True)
    per_sheet = COLS * 5
    for s in range(0, len(rows), per_sheet):
        chunk = rows[s:s + per_sheet]
        n_rows = (len(chunk) + COLS - 1) // COLS
        sheet = np.full((n_rows * (CELL_H + 22), COLS * CELL_W, 3), 255, np.uint8)
        for i, r in enumerate(chunk):
            img = cv2.imdecode(np.fromfile(str(args.dir / r['file']), dtype=np.uint8), cv2.IMREAD_COLOR)
            h, w = img.shape[:2]
            k = min((CELL_W - 6) / w, CELL_H / h)
            img = cv2.resize(img, (max(1, int(w * k)), max(1, int(h * k))),
                             interpolation=cv2.INTER_AREA if k < 1 else cv2.INTER_NEAREST)
            y0, x0 = (i // COLS) * (CELL_H + 22), (i % COLS) * CELL_W
            sheet[y0 + 22:y0 + 22 + img.shape[0], x0 + 3:x0 + 3 + img.shape[1]] = img
            cv2.putText(sheet, f"#{s + i} {r['label']} {h}px", (x0 + 3, y0 + 16),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 0, 200), 1, cv2.LINE_AA)
        out = args.out / f'sheet_{s // per_sheet:02d}.png'
        cv2.imencode('.png', sheet)[1].tofile(str(out))
        print(out)
    (args.out / 'index.json').write_text(json.dumps([r['file'] for r in rows], ensure_ascii=False), encoding='utf-8')


PAGE = """<!DOCTYPE html><html lang="zh-Hant"><meta charset="utf-8"><title>樣本檢查</title>
<style>
body{font-family:system-ui,sans-serif;margin:16px;background:#f4f4f4}
h2{margin:24px 0 8px}
.grid{display:flex;flex-wrap:wrap;gap:8px}
figure{margin:0;background:#fff;border:3px solid #fff;border-radius:6px;padding:4px;cursor:pointer;width:200px}
figure img{width:100%;height:110px;object-fit:contain;image-rendering:pixelated;background:#222}
figure figcaption{font-size:12px;color:#555}
figure.rej{border-color:#d33;opacity:.45}
header{position:sticky;top:0;background:#f4f4f4;padding:8px 0;border-bottom:1px solid #ccc}
button{font-size:16px;padding:6px 14px}
</style>
<header><b>點一下縮圖＝剔除（框錯車、不是車牌、或人眼也讀不出來）。</b>
再點一次取消。 已剔除 <span id="n">0</span> 張
<button id="dl">完成：下載 rejected.txt</button></header>
__BODY__
<script>
const rej=new Set(JSON.parse(localStorage.getItem('rej-'+location.pathname)||'[]'));
const save=()=>{localStorage.setItem('rej-'+location.pathname,JSON.stringify([...rej]));document.getElementById('n').textContent=rej.size};
document.querySelectorAll('figure').forEach(f=>{if(rej.has(f.dataset.file))f.classList.add('rej');
 f.onclick=()=>{const k=f.dataset.file;rej.has(k)?rej.delete(k):rej.add(k);f.classList.toggle('rej');save()}});
save();
document.getElementById('dl').onclick=()=>{const a=document.createElement('a');
 a.href=URL.createObjectURL(new Blob([[...rej].join('\\n')+'\\n'],{type:'text/plain'}));a.download='rejected.txt';a.click()};
</script></html>"""


def page(args):
    rows = load_rows(args.dir, args.labels, args.exclude)
    groups: dict[str, list] = {}
    for r in rows:
        groups.setdefault(r['label'], []).append(r)
    body = []
    for label, items in groups.items():
        body.append(f'<h2>{html.escape(label)}（{len(items)} 張）</h2><div class="grid">')
        for r in items:
            f = html.escape(r['file'])
            body.append(f'<figure data-file="{f}"><img src="{f}" loading="lazy">'
                        f'<figcaption>{html.escape(r["source"] or "")} {r["time"] if r["time"] is not None else ""}</figcaption></figure>')
        body.append('</div>')
    out = args.dir / (args.name or 'review.html')
    out.write_text(PAGE.replace('__BODY__', '\n'.join(body)), encoding='utf-8')
    print(out)


def apply(args):
    rejected = {x.strip() for x in args.rejected.read_text(encoding='utf-8').splitlines() if x.strip()}
    manifest = args.dir / 'manifest.jsonl'
    lines = [line for line in manifest.read_text(encoding='utf-8').splitlines() if line.strip()]
    kept = []
    (args.dir / 'rejected').mkdir(exist_ok=True)
    moved = 0
    for line in lines:
        r = json.loads(line)
        if r['file'] in rejected:
            src = args.dir / r['file']
            if src.exists():
                shutil.move(str(src), str(args.dir / 'rejected' / r['file']))
            with (args.dir / 'rejected' / 'manifest.jsonl').open('a', encoding='utf-8') as f:
                f.write(line + '\n')
            moved += 1
        else:
            kept.append(line)
    manifest.write_text('\n'.join(kept) + '\n', encoding='utf-8')
    print(f'剔除 {moved} 張，保留 {len(kept)} 張')


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest='cmd', required=True)
    for name in ('montage', 'html'):
        p = sub.add_parser(name)
        p.add_argument('--dir', required=True, type=Path)
        p.add_argument('--labels')
        p.add_argument('--exclude')
        if name == 'montage':
            p.add_argument('--out', required=True, type=Path)
        else:
            p.add_argument('--name')
    p = sub.add_parser('apply')
    p.add_argument('--dir', required=True, type=Path)
    p.add_argument('--rejected', required=True, type=Path)
    args = ap.parse_args()
    {'montage': montage, 'html': page, 'apply': apply}[args.cmd](args)


if __name__ == '__main__':
    main()
