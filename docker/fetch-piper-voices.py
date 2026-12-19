"""Download Piper voices into a models folder and verify each file's size and MD5.

Same source and checks as scripts/setup-piper.ps1: the official catalogue
https://huggingface.co/rhasspy/piper-voices (voices.json lists size_bytes and md5_digest).
Files are stored flat as <voice>.onnx and <voice>.onnx.json, the layout the API expects.

Usage: python fetch-piper-voices.py <models_dir> <voice_id> [<voice_id> ...]
"""

import hashlib
import json
import os
import sys
import urllib.request

BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/main/"


def fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "ai-video-studio-docker-build"})
    with urllib.request.urlopen(req, timeout=600) as r:
        return r.read()


def main() -> None:
    if len(sys.argv) < 3:
        sys.exit("usage: fetch-piper-voices.py <models_dir> <voice_id> [...]")
    models, voices = sys.argv[1], sys.argv[2:]
    os.makedirs(models, exist_ok=True)
    catalog = json.loads(fetch(BASE + "voices.json"))
    for voice in voices:
        entry = catalog.get(voice)
        if not entry:
            sys.exit(f"voice {voice} is not in the Piper catalogue")
        for rel, info in entry["files"].items():
            name = os.path.basename(rel)
            if not (name.endswith(".onnx") or name.endswith(".onnx.json") or name == "MODEL_CARD"):
                continue
            data = fetch(BASE + rel)
            if len(data) != int(info["size_bytes"]) or hashlib.md5(data).hexdigest() != info["md5_digest"]:
                sys.exit(f"{rel} failed size/MD5 verification")
            dest = os.path.join(models, f"{voice}.MODEL_CARD" if name == "MODEL_CARD" else name)
            with open(dest, "wb") as f:
                f.write(data)
            print(f"verified {dest} ({len(data)} bytes)")


if __name__ == "__main__":
    main()
