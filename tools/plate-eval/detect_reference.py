"""以 open-image-models 的 Python 前後處理跑車牌偵測，作為瀏覽器版 plate-ocr/onnx-plate-detector.js 的對照。

輸出 JSON：{ 檔名: [[x1, y1, x2, y2, score], ...] }，座標為原圖像素的浮點數（未經 int() 截斷）、夾在畫面內，
依分數由高到低。瀏覽器版的對應結果由 tools/plate-eval/run-detect-eval.mjs 產生，比對用 compare-detect.mjs。

用法：
  .venv/Scripts/python tools/plate-eval/detect_reference.py --folder <整張畫面資料夾> --model <onnx> --out <輸出.json> [--threshold 0.1]
"""
import argparse
import json
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort
from open_image_models.detection.core.yolo_v9.preprocess import preprocess


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--folder', type=Path, required=True)
    ap.add_argument('--model', type=Path, required=True)
    ap.add_argument('--out', type=Path, required=True)
    ap.add_argument('--threshold', type=float, default=0.1)
    args = ap.parse_args()

    session = ort.InferenceSession(str(args.model), providers=['CPUExecutionProvider'])
    result = {}
    for f in sorted(args.folder.glob('*.png')):
        img = cv2.imdecode(np.fromfile(str(f), dtype=np.uint8), cv2.IMREAD_COLOR)
        h, w = img.shape[:2]
        x, (r, _), (dw, dh) = preprocess(img, 640)
        pred = session.run(None, {session.get_inputs()[0].name: x})[0]
        boxes = []
        for row in pred:
            if row[0] != 0 or row[6] < args.threshold:
                continue
            x1 = min(max((row[1] - dw) / r, 0), w)
            y1 = min(max((row[2] - dh) / r, 0), h)
            x2 = min(max((row[3] - dw) / r, 0), w)
            y2 = min(max((row[4] - dh) / r, 0), h)
            if x2 > x1 and y2 > y1:
                boxes.append([float(x1), float(y1), float(x2), float(y2), float(row[6])])
        result[f.name] = sorted(boxes, key=lambda b: -b[4])
    args.out.write_text(json.dumps(result), encoding='utf-8')
    print(f'{len(result)} 張，共 {sum(len(v) for v in result.values())} 個框')


if __name__ == '__main__':
    main()
