"""從手動裁切樣本還原「擷取縮圖當下的整張畫面」，供自動偵測車牌的評估使用。

手動樣本的 manifest.jsonl 每筆有 source（影片檔名）、time（擷取時的影片秒數）、crop（手動框，影片像素）、
videoSize。本工具依序讀畫格（不用時間跳轉：HEVC 等格式跳轉不準），在 time 前後一段時間內，
挑「畫格中 crop 範圍」與樣本 PNG 最接近的那一格，存成整張 PNG。

輸出到 --out（必須在 repo 以外：畫面含車牌與時間地點）：
  <序號>.png、manifest.jsonl（file、label、crop、videoSize、sampleFile、frameIndex、frameTime、mse）

用法：
  .venv/Scripts/python tools/plate-eval/restore_fullframes.py --samples <手動樣本資料夾> --videos <影片根目錄> --out <輸出資料夾>
  [--window 1.0]

影片在 --videos 底下遞迴尋找同名檔案，只開影片檔。輸出只印序號與比對誤差，不印車牌。
"""
import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path

import cv2
import numpy as np

VIDEO_EXT = {'.mp4', '.mov', '.m4v', '.ts', '.mkv', '.avi'}


def find_videos(root: Path, names: set[str]) -> dict[str, Path]:
    found = {}
    for p in root.rglob('*'):
        if p.is_file() and p.suffix.lower() in VIDEO_EXT and p.name in names:
            found.setdefault(p.name, p)
    return found


def crop_mse(frame, crop, sample) -> float:
    x, y, w, h = crop['x'], crop['y'], crop['w'], crop['h']
    region = frame[y:y + h, x:x + w]
    if region.shape[:2] != sample.shape[:2]:
        region = cv2.resize(region, (sample.shape[1], sample.shape[0]), interpolation=cv2.INTER_AREA)
    diff = region.astype(np.float32) - sample.astype(np.float32)
    return float((diff * diff).mean())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--samples', type=Path, required=True)
    ap.add_argument('--videos', type=Path, required=True)
    ap.add_argument('--out', type=Path, required=True)
    ap.add_argument('--window', type=float, default=1.0, help='在 time 前後幾秒內找最相符的畫格')
    args = ap.parse_args()

    rows = [json.loads(line) for line in (args.samples / 'manifest.jsonl').read_text(encoding='utf-8').splitlines() if line.strip()]
    by_source = defaultdict(list)
    for i, r in enumerate(rows):
        by_source[r['source']].append(i)
    videos = find_videos(args.videos, set(by_source))
    args.out.mkdir(parents=True, exist_ok=True)

    samples = {}
    for i, r in enumerate(rows):
        samples[i] = cv2.imdecode(np.fromfile(str(args.samples / r['file']), dtype=np.uint8), cv2.IMREAD_COLOR)

    best = {}  # 序號 → (mse, frame_index, frame_time, frame)
    second = {}
    missing = [i for s, idx in by_source.items() if s not in videos for i in idx]
    for source, indices in by_source.items():
        path = videos.get(source)
        if not path:
            continue
        cap = cv2.VideoCapture(str(path))
        fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        last = max(rows[i]['time'] for i in indices) + args.window
        index = 0
        while True:
            t = index / fps
            if t > last or not cap.grab():
                break
            near = [i for i in indices if abs(rows[i]['time'] - t) <= args.window]
            if near:
                ok, frame = cap.retrieve()
                if not ok:
                    break
                for i in near:
                    r = rows[i]
                    if frame.shape[1] != r['videoSize'][0] or frame.shape[0] != r['videoSize'][1]:
                        continue
                    mse = crop_mse(frame, r['crop'], samples[i])
                    if i not in best or mse < best[i][0]:
                        if i in best:
                            second[i] = best[i][0]
                        best[i] = (mse, index, t, frame.copy())
                    elif i not in second or mse < second[i]:
                        second[i] = mse
            index += 1
        cap.release()

    with open(args.out / 'manifest.jsonl', 'w', encoding='utf-8') as f:
        for i, r in enumerate(rows):
            if i not in best:
                continue
            mse, frame_index, frame_time, frame = best[i]
            name = f'{i:03d}.png'
            cv2.imencode('.png', frame)[1].tofile(str(args.out / name))
            f.write(json.dumps({
                'file': name, 'label': r['label'], 'crop': r['crop'], 'videoSize': r['videoSize'],
                'sampleFile': r['file'], 'frameIndex': frame_index, 'frameTime': round(frame_time, 4),
                'mse': round(mse, 2), 'secondMse': round(second.get(i, -1), 2), 'time': r['time']
            }, ensure_ascii=False) + '\n')
            print(f'{i:03d} mse={mse:7.1f} second={second.get(i, -1):7.1f} dt={frame_time - r["time"]:+.3f}s')
    print(f'還原 {len(best)}/{len(rows)} 張；找不到影片 {len(missing)} 張', file=sys.stderr)


if __name__ == '__main__':
    main()
