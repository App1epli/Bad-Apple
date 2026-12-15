"""Rebuild assets/frames.bin and assets/audio.m4a from bad_apple.mp4.

Usage: python tools/build_data.py [path/to/ffmpeg]      (needs numpy and ffmpeg)

frames.bin is a gzip stream of 1-bit 192x108 frames at 30 fps (1 = light).
Every frame after the first is stored XORed with the previous one, so unchanged
areas are zeros and compress well. app.js undoes this in unpackFrames().
"""
import gzip
import subprocess
import sys
from pathlib import Path

import numpy as np

COLS, ROWS, FPS = 192, 108, 30
ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "bad_apple.mp4"
ASSETS = ROOT / "assets"
ffmpeg = sys.argv[1] if len(sys.argv) > 1 else "ffmpeg"

ASSETS.mkdir(exist_ok=True)
raw = subprocess.run(
    [ffmpeg, "-v", "error", "-i", str(SOURCE), "-an",
     "-vf", f"fps={FPS},scale={COLS}:{ROWS}:flags=area,format=gray",
     "-f", "rawvideo", "-"],
    check=True, stdout=subprocess.PIPE).stdout

frames = np.frombuffer(raw, np.uint8).reshape(-1, COLS * ROWS)
bits = np.packbits(frames >= 128, axis=1)
delta = bits.copy()
delta[1:] ^= bits[:-1]
packed = gzip.compress(delta.tobytes(), 9, mtime=0)
(ASSETS / "frames.bin").write_bytes(packed)

subprocess.run(
    [ffmpeg, "-v", "error", "-y", "-i", str(SOURCE), "-vn", "-c:a", "copy",
     "-movflags", "+faststart", str(ASSETS / "audio.m4a")],
    check=True)

print(f"{len(frames)} frames, frames.bin {len(packed) / 1e6:.2f} MB")
