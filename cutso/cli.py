"""Linha de comando: python -m cutso.cli analyze <url|arquivo> | clips <video> | render <clip>"""
from __future__ import annotations

import sys
import time
from pathlib import Path

from . import db, jobs, services


def wait(job_id: str) -> None:
    last = ""
    while True:
        j = jobs.get(job_id)
        line = f"{j['status']} {j['progress'] or 0:.0f}% {j['message'] or ''}"
        if line != last:
            print(line, flush=True)
            last = line
        if j["status"] in ("done", "failed"):
            if j["status"] == "failed":
                print("ERRO:", j["error"])
                sys.exit(1)
            return
        time.sleep(2)


def main(argv: list[str]) -> None:
    jobs.start_worker()
    cmd = argv[0] if argv else "help"
    if cmd == "analyze":
        src = argv[1]
        r = services.add_video_file(Path(src)) if Path(src).exists() else services.add_video_url(src)
        print("video:", r["video_id"])
        wait(r["job_id"])
        for c in services.list_clips(r["video_id"]):
            print(f"{c['score']:>4}  {c['start']:>7.1f}-{c['end']:<7.1f} ({c['end']-c['start']:.0f}s)  {c['title']}  [{c['reason']}]")
    elif cmd == "clips":
        for c in services.list_clips(argv[1]):
            print(c["id"], c["score"], f"{c['start']:.1f}-{c['end']:.1f}", c["title"])
    elif cmd == "render":
        r = services.start_render(argv[1], mode=argv[2] if len(argv) > 2 else "fill")
        wait(r["job_id"])
        print(services.get_render(r["render_id"]))
    else:
        print(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
