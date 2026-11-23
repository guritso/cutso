"""Renderização vertical 9:16 com legendas palavra por palavra (ffmpeg + libass).

Sem marca d'água. Limite de duração configurável (90 s por padrão para Reels).
"""
from __future__ import annotations

import re
import subprocess
from pathlib import Path
from typing import Callable

from .. import config

W, H = 1080, 1920
TERMINAL = re.compile(r"[.!?…]$")


def _ts(t: float) -> str:
    t = max(0.0, t)
    h, rem = divmod(t, 3600)
    m, s = divmod(rem, 60)
    return f"{int(h)}:{int(m):02d}:{s:05.2f}"


def _clean(w: str, upper: bool) -> str:
    w = w.replace("{", "").replace("}", "").replace("\\", "")
    return w.upper() if upper else w


def build_ass(transcript: dict, start: float, end: float, upper: bool = True,
              font: str = "DejaVu Sans", size: int = 76, margin_v: int = 520,
              highlight: str = "&H0000E5FF&") -> str:
    words = [w for seg in transcript["segments"] for w in seg.get("words", [])
             if w["end"] > start and w["start"] < end]
    chunks: list[list[dict]] = []
    cur: list[dict] = []
    for i, w in enumerate(words):
        cur.append(w)
        nxt = words[i + 1] if i + 1 < len(words) else None
        gap = (nxt["start"] - w["end"]) if nxt else 9
        if len(cur) >= 4 or gap > 0.6 or TERMINAL.search(w["w"]):
            chunks.append(cur)
            cur = []
    if cur:
        chunks.append(cur)

    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,{font},{size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,7,2,2,70,70,{margin_v},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    lines = []
    for ci, ch in enumerate(chunks):
        for k, w in enumerate(ch):
            s = w["start"] - start
            e = (ch[k + 1]["start"] - start) if k + 1 < len(ch) else (w["end"] - start + 0.05)
            if k + 1 == len(ch) and ci + 1 < len(chunks):
                e = min(e, chunks[ci + 1][0]["start"] - start)
            if e - s > 0.8 and k + 1 < len(ch):
                e = w["end"] - start + 0.1
            parts = []
            for m, x in enumerate(ch):
                txt = _clean(x["w"], upper)
                if m == k:
                    parts.append("{\\c" + highlight + "\\fscx108\\fscy108}" + txt + "{\\r}")
                else:
                    parts.append(txt)
            lines.append(f"Dialogue: 0,{_ts(s)},{_ts(e)},Cap,,0,0,0,,{' '.join(parts)}")
    return header + "\n".join(lines) + "\n"


def render(video: Path, transcript: dict, start: float, end: float, out: Path,
           mode: str = "fill", crop_x: float = 0.5, captions: bool = True, upper: bool = True,
           max_seconds: float | None = config.MAX_REEL_SECONDS,
           on_progress: Callable[[float], None] | None = None) -> dict:
    dur = end - start
    if dur <= 0:
        raise ValueError("fim precisa ser maior que o início")
    if max_seconds and dur > max_seconds:
        raise ValueError(f"o corte tem {dur:.1f}s e o limite é {max_seconds:.0f}s (Reels do Instagram/Facebook)")
    out.parent.mkdir(parents=True, exist_ok=True)
    work = out.parent
    ass_name = out.stem + ".ass"
    if captions:
        (work / ass_name).write_text(build_ass(transcript, start, end, upper=upper), encoding="utf-8")
    sub = f",ass={ass_name}" if captions else ""
    cx = min(max(crop_x, 0.0), 1.0)
    if mode == "blur":
        vf = (f"[0:v]split[a][b];[a]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},boxblur=30:5[bg];"
              f"[b]scale={W}:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2{sub},format=yuv420p[v]")
    else:
        vf = (f"[0:v]scale={W}:{H}:force_original_aspect_ratio=increase,"
              f"crop={W}:{H}:(iw-{W})*{cx}:(ih-{H})/2{sub},format=yuv420p[v]")
    cmd = [
        "ffmpeg", "-y", "-v", "error", "-progress", "pipe:1", "-nostats",
        "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", str(video),
        "-filter_complex", vf, "-map", "[v]", "-map", "0:a:0?",
        "-af", "loudnorm=I=-14:TP=-1.5:LRA=11",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
        "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(out),
    ]
    p = subprocess.Popen(cmd, cwd=work, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    assert p.stdout is not None
    for line in p.stdout:
        if line.startswith("out_time_ms=") and on_progress:
            try:
                on_progress(min(99.0, 100 * int(line.split("=")[1]) / 1e6 / dur))
            except ValueError:
                pass
    err = p.stderr.read() if p.stderr else ""
    if p.wait() != 0:
        raise RuntimeError("ffmpeg falhou: " + err[-400:])
    return {"duration": dur, "size": out.stat().st_size}
