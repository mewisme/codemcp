"""Downloads the CC0 recordings listed in samples.json. Files already present are checked by size.

`--verify` also hashes every file. Set FILM_SAMPLES to keep them somewhere else.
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

HERE = Path(__file__).resolve().parent
SAMPLES = Path(os.environ.get("FILM_SAMPLES", HERE / "samples"))
MANIFEST = HERE / "samples.json"
ATTEMPTS = 5


def intact(target: Path, entry: dict, verify: bool) -> bool:
    if not target.is_file() or target.stat().st_size != entry["size"]:
        return False
    return not verify or hashlib.sha256(target.read_bytes()).hexdigest() == entry["sha256"]


def download(url: str, entry: dict) -> bytes:
    for attempt in range(ATTEMPTS):
        try:
            with urllib.request.urlopen(url, timeout=60) as reply:
                data = reply.read()
            if hashlib.sha256(data).hexdigest() == entry["sha256"]:
                return data
            problem: Exception = ValueError(f"checksum mismatch: {entry['path']}")
        except OSError as error:  # URLError, time-outs and dropped connections
            if isinstance(error, urllib.error.HTTPError) and error.code == 404:
                raise
            problem = error
        if attempt < ATTEMPTS - 1:
            time.sleep(2**attempt)
    raise problem


def fetch(base: str, entry: dict, verify: bool) -> bool:
    """True if the file had to be downloaded."""
    target = SAMPLES / entry["path"]
    if intact(target, entry, verify):
        return False
    data = download(base + urllib.parse.quote(entry["path"]), entry)
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(target.name + ".part")  # an interrupted run never leaves half a file
    part.write_bytes(data)
    part.replace(target)
    return True


def main() -> None:
    verify = "--verify" in sys.argv[1:]
    jobs = [
        (f"https://raw.githubusercontent.com/{source['repository']}/{source['commit']}/", entry)
        for source in json.loads(MANIFEST.read_text("utf8"))["sources"]
        for entry in source["files"]
    ]
    with ThreadPoolExecutor(12) as pool:
        fetched = sum(pool.map(lambda job: fetch(*job, verify), jobs))
    size = sum(entry["size"] for _, entry in jobs) / 1e6
    print(f"{len(jobs)} files, {size:.0f} MB in {SAMPLES}: {fetched} fetched, {len(jobs) - fetched} already there")


if __name__ == "__main__":
    main()
