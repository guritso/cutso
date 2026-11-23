"""Transcrição local com faster-whisper (CPU, sem API paga)."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Callable

from .. import config

_model = None


def _get_model():
    global _model
    if _model is None:
        from faster_whisper import WhisperModel

        _model = WhisperModel(
            config.WHISPER_MODEL, device="cpu", compute_type="int8",
            cpu_threads=config.WHISPER_THREADS,
        )
    return _model


def extract_audio(video: Path, wav: Path) -> None:
    r = subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(video), "-vn", "-ac", "1", "-ar", "16000", str(wav)],
        capture_output=True, text=True,
    )
    if r.returncode != 0:
        raise RuntimeError("falha ao extrair áudio: " + r.stderr[-300:])


def _load_wav(wav: Path):
    """Lê o WAV 16 kHz mono direto em numpy (evita depender da versão do PyAV)."""
    import wave

    import numpy as np

    with wave.open(str(wav), "rb") as f:
        raw = f.readframes(f.getnframes())
    return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0


def transcribe(video: Path, out_json: Path, language: str | None = None,
               on_progress: Callable[[float], None] | None = None) -> dict:
    wav = out_json.with_suffix(".wav")
    extract_audio(video, wav)
    try:
        model = _get_model()
        segs, info = model.transcribe(
            _load_wav(wav), language=language, word_timestamps=True, vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 300}, beam_size=1,
        )
        result = {"language": info.language, "duration": info.duration, "segments": []}
        for s in segs:
            result["segments"].append({
                "start": s.start, "end": s.end, "text": s.text.strip(),
                "words": [{"w": w.word.strip(), "start": w.start, "end": w.end} for w in (s.words or [])],
            })
            if on_progress and info.duration:
                on_progress(min(99.0, 100 * s.end / info.duration))
    finally:
        wav.unlink(missing_ok=True)
    out_json.write_text(json.dumps(result, ensure_ascii=False))
    return result
