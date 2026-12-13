"""從已知車牌的影片/圖片自動抽出車牌裁切圖，產生與收集模式相同格式的樣本資料夾。

用途：取代手動逐張裁切。來源的「答案」取自資料夾名或檔名（例如 ABC-1234/ 底下的影片，
或 ABC_1234.mp4），工具只負責找出畫面中屬於這台車的車牌並裁切。

流程：
  1. 影片每隔 --step 秒取一格；圖片視為單格。
  2. 以 open-image-models 的 YOLOv9 車牌偵測器找出所有車牌框。
  3. 影片中以位置與大小把相鄰取樣格的框串成軌跡（track）。
  4. 每個框用 fast-plate-ocr 讀一次；軌跡中只要有讀數與答案夠接近，整條軌跡都算目標車。
     如此連 OCR 讀錯或讀不到的難樣本也會被收進來，避免樣本只剩「好認的」。
  5. 每台車挑出時間與大小盡量分散的若干張，四周留白模仿手動裁切（依 --margins 的分布）。
  6. 輸出 PNG 與 manifest.jsonl（欄位同收集模式，另加 auto 欄位記錄偵測資訊）。

輸出含真實車牌，必須放在 repo 以外的資料夾。

用法（repo 根目錄）：
  .venv/Scripts/python tools/plate-dataset-auto/extract_plates.py --src <來源資料夾> --out <輸出資料夾>
  [--margins <手動樣本資料夾>] [--per-car 20] [--step 0.2]
"""
from __future__ import annotations

import argparse
import json
import random
import re
import sys
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np

VIDEO_EXT = {'.mp4', '.mov', '.avi', '.mkv', '.ts', '.m4v'}
IMAGE_EXT = {'.jpg', '.jpeg', '.png', '.bmp', '.webp'}
PLATE_RE = re.compile(r'^([A-Z0-9]{2,4})[-_ ]([A-Z0-9]{2,4})$')

# 手動裁切的預設留白（車牌框寬高的倍數：左、上、右、下），沒有 --margins 時使用
DEFAULT_MARGINS = [(0.25, 0.45, 0.25, 0.45)]
PATCH_MARGIN = 1.5           # 偵測當下保留車牌框寬高幾倍的周圍區域，供之後加留白裁切
MIN_PLATE_HEIGHT = 14       # 偵測與串軌跡用的最小框高
MIN_PICK_HEIGHT = 30        # 挑進樣本的最小框高：人工檢查時 30px 以下全部讀不出來
EDGE_MARGIN = 3             # 框距離畫面邊緣小於此像素視為車牌被切掉，不挑
TRACK_MAX_GAP = 3           # 軌跡允許中斷的取樣格數


def label_from_name(name: str) -> str | None:
    m = PLATE_RE.match(name.strip().upper())
    return f'{m.group(1)}-{m.group(2)}' if m else None


def edit_distance(a: str, b: str) -> int:
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def collect_sources(root: Path) -> list[tuple[str, Path]]:
    """回傳 (答案, 檔案路徑)。只收資料夾名或檔名可解析為車牌的影片與圖片。"""
    out = []
    for p in sorted(root.iterdir()):
        if p.is_dir():
            label = label_from_name(p.name)
            if not label:
                continue
            for f in sorted(p.rglob('*')):
                if f.is_file() and f.suffix.lower() in VIDEO_EXT | IMAGE_EXT:
                    out.append((label, f))
        elif p.suffix.lower() in VIDEO_EXT | IMAGE_EXT:
            label = label_from_name(p.stem)
            if label:
                out.append((label, p))
    return out


@dataclass
class Det:
    source: Path
    time: float | None
    frame_size: tuple[int, int]          # (寬, 高)
    box: tuple[int, int, int, int]       # x1, y1, x2, y2
    conf: float
    ocr: str = ''
    sharp: float = 0.0
    track: int = -1
    patch: object = None                 # 偵測當下保留的車牌周圍區域（含最大留白）
    patch_origin: tuple[int, int] = (0, 0)


@dataclass
class Track:
    dets: list[Det] = field(default_factory=list)
    last_index: int = 0


class Engine:
    def __init__(self):
        from open_image_models import LicensePlateDetector
        from fast_plate_ocr import LicensePlateRecognizer
        self.det = LicensePlateDetector(detection_model='yolo-v9-t-640-license-plate-end2end', conf_thresh=0.3)
        self.ocr = LicensePlateRecognizer('cct-s-v2-global-model')

    def detect(self, frame) -> list[tuple[tuple[int, int, int, int], float]]:
        h, w = frame.shape[:2]
        out = []
        for d in self.det.predict(frame):
            b = d.bounding_box
            x1, y1, x2, y2 = max(0, b.x1), max(0, b.y1), min(w, b.x2), min(h, b.y2)
            if y2 - y1 >= MIN_PLATE_HEIGHT and x2 > x1:
                out.append(((x1, y1, x2, y2), float(d.confidence)))
        return out

    def read(self, crop) -> str:
        r = self.ocr.run(crop)
        text = r[0].plate if r else ''
        return re.sub(r'[^A-Z0-9]', '', text.upper())


def sharpness(gray) -> float:
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def same_plate(a: tuple, b: tuple) -> bool:
    aw, ah = a[2] - a[0], a[3] - a[1]
    bw, bh = b[2] - b[0], b[3] - b[1]
    dist = np.hypot((a[0] + a[2] - b[0] - b[2]) / 2, (a[1] + a[3] - b[1] - b[3]) / 2)
    ratio = (bw * bh) / max(1, aw * ah)
    return dist < 1.5 * max(aw, bw) and 0.4 < ratio < 2.5


def process_frame(engine, frame, source, t, dets_out):
    h, w = frame.shape[:2]
    found = []
    for box, conf in engine.detect(frame):
        x1, y1, x2, y2 = box
        crop = frame[y1:y2, x1:x2]
        d = Det(source, t, (w, h), box, conf, engine.read(crop),
                sharpness(cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)))
        # 當下就保留周圍區域：事後用時間跳轉重讀畫格，對 HEVC 等格式不準確
        bw, bh = x2 - x1, y2 - y1
        px1, py1 = max(0, int(x1 - PATCH_MARGIN * bw)), max(0, int(y1 - PATCH_MARGIN * bh))
        px2, py2 = min(w, int(x2 + PATCH_MARGIN * bw)), min(h, int(y2 + PATCH_MARGIN * bh))
        d.patch = frame[py1:py2, px1:px2].copy()
        d.patch_origin = (px1, py1)
        dets_out.append(d)
        found.append(d)
    return found


def scan_video(engine, path: Path, step: float, frames_cache: dict) -> list[Det]:
    cap = cv2.VideoCapture(str(path))
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    every = max(1, round(fps * step))
    dets: list[Det] = []
    tracks: list[Track] = []
    index = sample = 0
    while True:
        if not cap.grab():
            break
        if index % every == 0:
            ok, frame = cap.retrieve()
            if not ok:
                break
            t = index / fps
            for d in process_frame(engine, frame, path, t, dets):
                best = None
                for ti, tr in enumerate(tracks):
                    if sample - tr.last_index <= TRACK_MAX_GAP and same_plate(tr.dets[-1].box, d.box):
                        best = ti
                        break
                if best is None:
                    tracks.append(Track())
                    best = len(tracks) - 1
                tracks[best].dets.append(d)
                tracks[best].last_index = sample
                d.track = best
            sample += 1
        index += 1
    cap.release()
    return dets


def scan_image(engine, path: Path) -> list[Det]:
    frame = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
    if frame is None:
        return []
    dets: list[Det] = []
    for i, d in enumerate(process_frame(engine, frame, path, None, dets)):
        d.track = i
    return dets


def target_dets(dets: list[Det], label: str) -> list[Det]:
    """軌跡中有一次讀數差 ≤1 碼，或兩次差 ≤2 碼，整條軌跡就算目標車。"""
    want = label.replace('-', '')
    by_track: dict[int, list[Det]] = {}
    for d in dets:
        by_track.setdefault(d.track, []).append(d)
    keep = []
    for ds in by_track.values():
        dist = [edit_distance(d.ocr, want) for d in ds if d.ocr]
        if sum(x <= 1 for x in dist) >= 1 or sum(x <= 2 for x in dist) >= 2:
            keep.extend(ds)
    return keep


def pick_diverse(dets: list[Det], label: str, n: int, rng: random.Random) -> list[Det]:
    """依車牌框高度分層，各層輪流挑，並避免同一來源時間太接近（< 0.4 秒）。
    讀對與讀錯的樣本交錯挑，避免全是好認的。"""
    want = label.replace('-', '')

    def usable(d):
        x1, y1, x2, y2 = d.box
        w, h = d.frame_size
        inside = x1 >= EDGE_MARGIN and y1 >= EDGE_MARGIN and x2 <= w - EDGE_MARGIN and y2 <= h - EDGE_MARGIN
        return inside and y2 - y1 >= MIN_PICK_HEIGHT

    dets = sorted(filter(usable, dets), key=lambda d: d.box[3] - d.box[1])
    if not dets:
        return []
    layers = 4
    buckets = [dets[i * len(dets) // layers:(i + 1) * len(dets) // layers] for i in range(layers)]
    for b in buckets:
        rng.shuffle(b)
        b.sort(key=lambda d: d.ocr == want)  # 讀錯的排前面，與讀對的交錯由輪流挑達成
    picked: list[Det] = []

    def too_close(d):
        return any(p.source == d.source and p.time is not None and d.time is not None
                   and abs(p.time - d.time) < 0.4 for p in picked)

    toggle = False
    while len(picked) < n and any(buckets):
        for b in buckets:
            if not b or len(picked) >= n:
                continue
            # 交替從開頭（讀錯）與結尾（讀對）取
            order = range(len(b) - 1, -1, -1) if toggle else range(len(b))
            for i in order:
                if not too_close(b[i]):
                    picked.append(b.pop(i))
                    break
            else:
                b.clear()
            toggle = not toggle
    return picked


def load_margins(engine, folder: Path | None) -> list[tuple[float, float, float, float]]:
    """在手動裁切的樣本上偵測車牌，算出手動裁切相對車牌框的四邊留白比例分布。"""
    if not folder:
        return DEFAULT_MARGINS
    margins = []
    for f in sorted(folder.glob('*.png')):
        img = cv2.imdecode(np.fromfile(str(f), dtype=np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            continue
        dets = engine.detect(img)
        if len(dets) != 1:
            continue
        (x1, y1, x2, y2), _ = dets[0]
        bw, bh = x2 - x1, y2 - y1
        h, w = img.shape[:2]
        margins.append((x1 / bw, y1 / bh, (w - x2) / bw, (h - y2) / bh))
    return margins or DEFAULT_MARGINS


def crop_with_margin(det: Det, margin, rng: random.Random):
    """從偵測當下保留的區域裁切；回傳的 crop 座標是原始畫格座標。"""
    x1, y1, x2, y2 = det.box
    bw, bh = x2 - x1, y2 - y1
    # 在選中的留白上再加 ±15% 的抖動，模仿手動框的不一致；上限為保留區域的大小
    ml, mt, mr, mb = (min(PATCH_MARGIN, m * rng.uniform(0.85, 1.15)) for m in margin)
    ox, oy = det.patch_origin
    ph, pw = det.patch.shape[:2]
    cx1 = max(ox, round(x1 - ml * bw))
    cy1 = max(oy, round(y1 - mt * bh))
    cx2 = min(ox + pw, round(x2 + mr * bw))
    cy2 = min(oy + ph, round(y2 + mb * bh))
    img = det.patch[cy1 - oy:cy2 - oy, cx1 - ox:cx2 - ox]
    return img, {'x': cx1, 'y': cy1, 'w': cx2 - cx1, 'h': cy2 - cy1}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True, type=Path)
    ap.add_argument('--out', required=True, type=Path)
    ap.add_argument('--margins', type=Path, help='手動裁切的樣本資料夾，用來模仿留白分布')
    ap.add_argument('--per-car', type=int, default=20)
    ap.add_argument('--step', type=float, default=0.2)
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--include-images', action='store_true',
                    help='也收圖片來源（預設只收影片：資料夾裡的圖片通常是加過標註或貼圖的成品截圖）')
    args = ap.parse_args()

    rng = random.Random(args.seed)
    engine = Engine()
    margins = load_margins(engine, args.margins)
    print(f'留白分布：{len(margins)} 筆', file=sys.stderr)

    by_label: dict[str, list[Det]] = {}
    stats = []
    for label, path in collect_sources(args.src):
        if path.suffix.lower() not in VIDEO_EXT and not args.include_images:
            continue
        dets = scan_video(engine, path, args.step, {}) if path.suffix.lower() in VIDEO_EXT else scan_image(engine, path)
        keep = target_dets(dets, label)
        kept = set(map(id, keep))
        for d in dets:
            if id(d) not in kept:
                d.patch = None
        by_label.setdefault(label, []).extend(keep)
        stats.append((label, path.name, len(dets), len(keep)))
        print(f'{path.name}: 偵測 {len(dets)} 個框，屬於目標車 {len(keep)} 個', file=sys.stderr)

    args.out.mkdir(parents=True, exist_ok=True)
    manifest = args.out / 'manifest.jsonl'
    seq = 0
    now = datetime.now().astimezone()
    with manifest.open('w', encoding='utf-8') as mf:
        for label, dets in sorted(by_label.items()):
            for d in pick_diverse(dets, label, args.per_car, rng):
                img, crop = crop_with_margin(d, rng.choice(margins), rng)
                seq += 1
                name = f'{label}_auto_{seq:04d}.png'
                cv2.imencode('.png', img)[1].tofile(str(args.out / name))
                x1, y1, x2, y2 = d.box
                mf.write(json.dumps({
                    'file': name, 'label': label, 'ocr': None,
                    'source': d.source.name,
                    'time': None if d.time is None else round(d.time, 3),
                    'crop': crop, 'videoSize': list(d.frame_size),
                    'savedAt': now.isoformat(timespec='seconds'),
                    'auto': {'box': [x1, y1, x2, y2], 'detConf': round(d.conf, 3),
                             'fastPlateOcr': d.ocr, 'sharpness': round(d.sharp, 1)},
                }, ensure_ascii=False) + '\n')
    print(f'完成：{seq} 張，{len(by_label)} 台車 → {args.out}', file=sys.stderr)


if __name__ == '__main__':
    main()
