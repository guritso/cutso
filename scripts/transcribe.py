#!/usr/bin/env python3
"""Transcrição de áudio para o Cutso usando faster-whisper (CPU, sem API externa).

Uso:
    python3 transcribe.py <audio.wav> [--model small] [--language auto|pt|en|...]
                          [--threads N] [--beam 5] [--model-dir DIR]

Saída: um único JSON no stdout:
    {"language": "en", "language_probability": 0.99, "duration": 840.05,
     "vad": true, "segments": [{"start":..,"end":..,"text":"..","words":[{"w":"..","start":..,"end":..}]}]}

Mensagens de diagnóstico vão para o stderr. Código de saída != 0 em caso de erro.

Comportamento importante: com música alta o filtro VAD pode apagar todas as
palavras. Quando isso acontece, a transcrição é repetida sem o filtro VAD.
"""
import argparse
import json
import sys


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def run_transcription(model, audio_path, language, beam, vad):
    kwargs = dict(
        beam_size=beam,
        word_timestamps=True,
        vad_filter=vad,
        condition_on_previous_text=False,
    )
    if vad:
        kwargs["vad_parameters"] = dict(min_silence_duration_ms=500)
    if language:
        kwargs["language"] = language

    segments_iter, info = model.transcribe(audio_path, **kwargs)

    segments = []
    word_count = 0
    for seg in segments_iter:
        text = (seg.text or "").strip()
        if not text:
            continue
        words = []
        for w in seg.words or []:
            token = (w.word or "").strip()
            if not token:
                continue
            words.append(
                {
                    "w": token,
                    "start": round(float(w.start), 3),
                    "end": round(float(w.end), 3),
                }
            )
        word_count += len(words)
        segments.append(
            {
                "start": round(float(seg.start), 3),
                "end": round(float(seg.end), 3),
                "text": text,
                "words": words,
            }
        )
    return segments, word_count, info


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("audio")
    ap.add_argument("--model", default="small")
    ap.add_argument("--language", default="auto")
    ap.add_argument("--threads", type=int, default=0)
    ap.add_argument("--beam", type=int, default=5)
    ap.add_argument("--model-dir", default=None)
    args = ap.parse_args()

    try:
        from faster_whisper import WhisperModel
    except ImportError:
        log("faster-whisper não está instalado (pip install faster-whisper)")
        return 3

    language = None if args.language in ("", "auto", None) else args.language

    log(f"carregando modelo '{args.model}' (cpu, int8)")
    model = WhisperModel(
        args.model,
        device="cpu",
        compute_type="int8",
        cpu_threads=max(0, args.threads),
        download_root=args.model_dir,
    )

    log("transcrevendo com filtro VAD")
    segments, word_count, info = run_transcription(model, args.audio, language, args.beam, True)
    used_vad = True

    if word_count == 0:
        # Música alta ou áudio contínuo: o VAD descartou tudo. Repete sem o filtro.
        log("VAD removeu todas as palavras; repetindo sem VAD")
        segments, word_count, info = run_transcription(model, args.audio, language, args.beam, False)
        used_vad = False

    out = {
        "language": info.language,
        "language_probability": round(float(info.language_probability or 0.0), 4),
        "duration": round(float(info.duration or 0.0), 3),
        "vad": used_vad,
        "segments": segments,
    }
    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        log(f"erro na transcrição: {exc}")
        sys.exit(1)
