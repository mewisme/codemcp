"""Downloads the recordings listed in samples.json and checks every one against its SHA-256.

VSCO 2 Community Edition, CC0 1.0. Set FILM_SAMPLES to keep them somewhere else.
"""

import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SAMPLES = Path(os.environ.get("FILM_SAMPLES", "I:/t/r2/samples"))
MANIFEST = Path(__file__).with_name("samples.json")


def intact(target: Path, entry: dict) -> bool:
    if not target.is_file() or target.stat().st_size != entry["size"]:
        return False
    return hashlib.sha256(target.read_bytes()).hexdigest() == entry["sha256"]


def fetch(base: str, entry: dict) -> str:
    target = SAMPLES / entry["path"]
    if intact(target, entry):
        return "kept"
    target.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(4):
        try:
            with urllib.request.urlopen(base + urllib.parse.quote(entry["path"]), timeout=120) as reply:
                data = reply.read()
            break
        except (urllib.error.URLError, TimeoutError):
            if attempt == 3:
                raise
            time.sleep(2**attempt)
    if hashlib.sha256(data).hexdigest() != entry["sha256"]:
        raise ValueError(f"checksum mismatch: {entry['path']}")
    target.write_bytes(data)
    return "fetched"


def main() -> None:
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    base = f"https://raw.githubusercontent.com/{manifest['repository']}/{manifest['commit']}/"
    with ThreadPoolExecutor(10) as pool:
        results = list(pool.map(lambda e: fetch(base, e), manifest["files"]))
    size = sum(e["size"] for e in manifest["files"]) / 1e6
    print(f"{len(results)} files, {size:.0f} MB in {SAMPLES}: {results.count('fetched')} fetched, {results.count('kept')} intact")


if __name__ == "__main__":
    sys.exit(main())
