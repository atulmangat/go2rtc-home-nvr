#!/usr/bin/env python3
"""
Decoupled real-time RTX 3060 YOLO detector sidecar for grid-stream.mjs.

Protocol:
- Reads raw 1920x1080 YUV420p frames (3,110,400 bytes each) from binary stdin.
- Runs FP16 YOLO inference on CUDA GPU (RTX 3060).
- Writes one compact JSON line per frame to stdout:
    {"ms": 12.3, "boxes": [{"x1": 100, "y1": 200, "x2": 180, "y2": 260, "conf": 0.84, "label": "DOG"}]}
- Never blocks the live 20fps video encoder — grid-stream.mjs only sends a frame when this worker is idle.
"""
import argparse
import json
import os
import sys
import time

import cv2
import numpy as np
import torch
from ultralytics import YOLO


def read_exact(stream, size: int) -> bytes | None:
    buf = bytearray(size)
    view = memoryview(buf)
    got = 0
    while got < size:
        n = stream.readinto(view[got:])
        if not n:
            return None
        got += n
    return buf


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    parser.add_argument("--model", type=str, default="yolo11s.pt")
    parser.add_argument("--imgsz", type=int, default=1280)
    parser.add_argument("--conf", type=float, default=0.25)
    parser.add_argument("--classes", type=str, default="16")
    args = parser.parse_args()

    w, h = args.width, args.height
    frame_bytes = (w * h * 3) // 2
    classes = [int(c.strip()) for c in args.classes.split(",") if c.strip().isdigit()]

    script_dir = os.path.dirname(os.path.abspath(__file__))
    os.chdir(script_dir)

    use_cuda = torch.cuda.is_available()
    device = 0 if use_cuda else "cpu"
    gpu_name = torch.cuda.get_device_name(0) if use_cuda else "cpu"

    model = YOLO(args.model)
    if use_cuda:
        model.to("cuda")

    # Warmup GPU kernels so first real frame is fast (~14-15ms)
    dummy = np.zeros((h, w, 3), dtype=np.uint8)
    quant = "fp16" if use_cuda else None
    for _ in range(2):
        model.predict(
            dummy,
            imgsz=args.imgsz,
            quantize=quant,
            classes=classes or None,
            conf=args.conf,
            verbose=False,
            device=device,
        )
    if use_cuda:
        torch.cuda.synchronize()

    names = model.names or {}
    emit({"ready": True, "gpu": gpu_name, "cuda": use_cuda, "model": args.model, "imgsz": args.imgsz})

    stdin_buf = sys.stdin.buffer
    yuv_h = (h * 3) // 2

    while True:
        raw = read_exact(stdin_buf, frame_bytes)
        if raw is None:
            break

        t0 = time.perf_counter()
        yuv = np.frombuffer(raw, dtype=np.uint8).reshape((yuv_h, w))
        bgr = cv2.cvtColor(yuv, cv2.COLOR_YUV2BGR_I420)

        results = model.predict(
            bgr,
            imgsz=args.imgsz,
            quantize=quant,
            classes=classes or None,
            conf=args.conf,
            verbose=False,
            device=device,
        )
        if use_cuda:
            torch.cuda.synchronize()
        ms = round((time.perf_counter() - t0) * 1000.0, 2)

        boxes_out = []
        if results and results[0].boxes is not None:
            for b in results[0].boxes:
                x1, y1, x2, y2 = [int(round(v)) for v in b.xyxy[0].tolist()]
                cls_id = int(b.cls[0])
                conf = round(float(b.conf[0]), 2)
                label = str(names.get(cls_id, cls_id)).upper()
                boxes_out.append({
                    "x1": max(0, min(w - 1, x1)),
                    "y1": max(0, min(h - 1, y1)),
                    "x2": max(0, min(w - 1, x2)),
                    "y2": max(0, min(h - 1, y2)),
                    "conf": conf,
                    "label": label,
                })

        emit({"ms": ms, "boxes": boxes_out})


if __name__ == "__main__":
    main()
