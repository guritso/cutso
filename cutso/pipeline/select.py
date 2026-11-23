"""Escolha dos melhores trechos, 100% local (heurísticas, sem IA paga).

A ideia: montar frases a partir das palavras transcritas, formar janelas de
frases consecutivas (20-75 s) e dar uma nota de 0 a 10 para cada janela com base
em sinais que costumam indicar um bom corte curto:

- gancho nos primeiros segundos (pergunta, número, palavra forte, "você");
- ritmo de fala (nem arrastado, nem atropelado) e poucas pausas longas;
- começa em início de frase e termina em fim de frase, seguido de pausa;
- conteúdo (palavras que não são "de ligação", nomes próprios, números);
- poucas muletas ("é", "tipo", "um", "uh").

Quem quiser, pode plugar um modelo de IA por cima (ver docs), mas nada aqui
depende disso.
"""
from __future__ import annotations

import math
import re
from collections import Counter
from dataclasses import dataclass

from .. import config

STOP = set("""
a an the and or but if so of to in on at by for with from as is are was were be been being it its this that these those
i you he she we they me him her us them my your his our their not no yes do does did have has had will would can could
should just very really about into over than then there here what which who whom when where why how
o os as um uma uns umas e ou mas se de do da dos das em no na nos nas por para com sem que quem como quando onde
eu tu ele ela nós vocês eles elas meu seu sua nosso não sim ser estar foi são era tem tinha vai vou já mais muito
""".split())

FILLERS = set("um uh uhm hmm er ah like tipo né então tá ahn eh".split())
CONNECTORS = set("and but so because which that then or also however anyway e mas porque então também".split())
INTERROG = set("why how what who when where which did do does is are can could would should por como quem quando onde qual será".split())
HOOK_WORDS = set("""
never always only biggest greatest first last secret mystery impossible actually truth wrong
nobody everyone nothing everything million billion imagine wait stop crazy shocking
nunca sempre único maior primeiro último segredo mistério impossível verdade errado ninguém todos nada imagine
""".split())

TERMINAL = re.compile(r"[.!?…][\"')\]]*$")


@dataclass
class Sentence:
    start: float
    end: float
    text: str
    words: list[dict]


def tokens(text: str) -> list[str]:
    return re.findall(r"[\wÀ-ÿ]+", text.lower())


def build_sentences(transcript: dict, max_gap: float = 0.8) -> list[Sentence]:
    words: list[dict] = []
    for seg in transcript["segments"]:
        ws = seg.get("words") or []
        if not ws and seg["text"]:
            parts = seg["text"].split()
            dur = (seg["end"] - seg["start"]) / max(len(parts), 1)
            ws = [{"w": p, "start": seg["start"] + i * dur, "end": seg["start"] + (i + 1) * dur} for i, p in enumerate(parts)]
        words.extend(ws)
    sents: list[Sentence] = []
    cur: list[dict] = []
    for i, w in enumerate(words):
        cur.append(w)
        nxt = words[i + 1] if i + 1 < len(words) else None
        gap = (nxt["start"] - w["end"]) if nxt else 99.0
        if TERMINAL.search(w["w"]) or gap > max_gap:
            sents.append(Sentence(cur[0]["start"], cur[-1]["end"], " ".join(x["w"] for x in cur), cur))
            cur = []
    if cur:
        sents.append(Sentence(cur[0]["start"], cur[-1]["end"], " ".join(x["w"] for x in cur), cur))
    return sents


def _gauss(x: float, mu: float, sigma: float) -> float:
    return math.exp(-0.5 * ((x - mu) / sigma) ** 2)


def hook_score(first: str, second: str = "") -> tuple[float, list[str]]:
    text = first if len(tokens(first)) >= 6 else (first + " " + second).strip()
    toks = tokens(text)
    s, why = 0.0, []
    if "?" in text:
        s += 0.45; why.append("pergunta no início")
    if toks and toks[0] in INTERROG:
        s += 0.2
    if re.search(r"\d", text):
        s += 0.15; why.append("número no gancho")
    if any(t in HOOK_WORDS for t in toks):
        s += 0.25; why.append("palavra forte no gancho")
    if "you" in toks or "você" in toks or "voce" in toks:
        s += 0.1
    return min(s, 1.0), why


def score_window(sents: list[Sentence], prev_end: float | None, next_start: float | None) -> tuple[float, list[str]]:
    dur = sents[-1].end - sents[0].start
    text = " ".join(s.text for s in sents)
    toks = tokens(text)
    if len(toks) < 25:
        return 0.0, []
    speech = sum(s.end - s.start for s in sents)
    wps = len(toks) / max(speech, 1e-6)
    silence_ratio = max(0.0, 1 - speech / dur)

    hook, why = hook_score(sents[0].text, sents[1].text if len(sents) > 1 else "")
    density = _gauss(wps, 2.7, 0.9)
    content = [t for t in toks if t not in STOP and t not in FILLERS]
    richness = min(1.0, (len(set(content)) / max(len(toks), 1)) / 0.45)
    caps = sum(1 for s in sents for w in s.words[1:] if w["w"][:1].isupper())
    nums = len(re.findall(r"\d+", text))
    entities = min(1.0, (caps + nums) * 100 / max(len(toks), 1) / 6)
    filler = sum(1 for t in toks if t in FILLERS) / max(len(toks), 1)

    ends_clean = 1.0 if TERMINAL.search(sents[-1].words[-1]["w"]) else 0.3
    starts_clean = 0.4 if tokens(sents[0].text)[:1] and tokens(sents[0].text)[0] in CONNECTORS else 1.0
    pause_before = 1.0 if prev_end is None or sents[0].start - prev_end >= 0.3 else 0.6
    pause_after = 1.0 if next_start is None or next_start - sents[-1].end >= 0.3 else 0.6
    complete = 0.4 * ends_clean + 0.3 * starts_clean + 0.15 * pause_before + 0.15 * pause_after
    length = _gauss(dur, 42, 18)

    score = (0.26 * hook + 0.14 * density + 0.12 * richness + 0.08 * entities
             + 0.22 * complete + 0.12 * length + 0.06 * (1 - min(silence_ratio * 3, 1))
             - 0.25 * min(filler * 6, 1))
    # calibra para uma escala parecida com a de ferramentas de corte (maioria entre 4 e 9)
    rating = max(0.0, min(10.0, 10 * (0.18 + 1.05 * score)))
    if ends_clean == 1.0:
        why.append("termina em fim de frase")
    if 2.2 <= wps <= 3.3:
        why.append(f"ritmo bom ({wps:.1f} palavras/s)")
    return rating, why


def _title(sents: list[Sentence]) -> str:
    best, best_s = sents[0].text, -1.0
    for s in sents[:4]:
        h, _ = hook_score(s.text)
        n = len(tokens(s.text))
        if n < 4:
            continue
        sc = h + (0.3 if 6 <= n <= 14 else 0) + 0.1 * (s is sents[0])
        if sc > best_s:
            best, best_s = s.text, sc
    t = best.strip().rstrip(".,;:")
    t = t[0].upper() + t[1:] if t else t
    if len(t) > 70:
        t = t[:70].rsplit(" ", 1)[0] + "…"
    return t


def _hashtags(text: str, n: int = 3) -> list[str]:
    c = Counter(t for t in tokens(text) if len(t) > 4 and t not in STOP and t not in FILLERS and not t.isdigit())
    return ["#" + w for w, _ in c.most_common(n)]


def select_clips(transcript: dict, min_len: float = 20, max_len: float = 75, max_clips: int = 12,
                 min_score: float = 3.0) -> list[dict]:
    max_len = min(max_len, config.MAX_REEL_SECONDS - 1.0)
    sents = build_sentences(transcript)
    total = transcript.get("duration") or (sents[-1].end if sents else 0)
    cands: list[tuple[float, int, int, list[str]]] = []
    for i in range(len(sents)):
        best = None
        for j in range(i, len(sents)):
            dur = sents[j].end - sents[i].start
            if dur > max_len:
                break
            if dur < min_len:
                continue
            prev_end = sents[i - 1].end if i > 0 else None
            next_start = sents[j + 1].start if j + 1 < len(sents) else None
            sc, why = score_window(sents[i : j + 1], prev_end, next_start)
            if best is None or sc > best[0]:
                best = (sc, i, j, why)
        if best:
            cands.append(best)
    cands.sort(key=lambda c: -c[0])
    chosen: list[tuple[float, int, int, list[str]]] = []
    for c in cands:
        if c[0] < min_score or len(chosen) >= max_clips:
            continue
        a0, a1 = sents[c[1]].start, sents[c[2]].end
        ok = True
        for d in chosen:
            b0, b1 = sents[d[1]].start, sents[d[2]].end
            ov = min(a1, b1) - max(a0, b0)
            if ov > 0.2 * min(a1 - a0, b1 - b0):
                ok = False
                break
        if ok:
            chosen.append(c)
    out = []
    for sc, i, j, why in chosen:
        win = sents[i : j + 1]
        start = max(0.0, win[0].start - 0.15)
        end = min(total, win[-1].end + 0.35) if total else win[-1].end + 0.35
        text = " ".join(s.text for s in win)
        desc = " ".join(s.text for s in win[:2])
        out.append({
            "start": round(start, 2), "end": round(end, 2), "score": round(sc, 1),
            "title": _title(win), "description": desc[:160], "hashtags": _hashtags(text),
            "reason": "; ".join(why) or "trecho coeso e completo",
        })
    out.sort(key=lambda c: -c["score"])
    return out
