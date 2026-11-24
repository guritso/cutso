import { MAX_REEL_SECONDS } from "./config.js";
import type { Transcript, TranscriptWord } from "./store.js";

const STOP = new Set(
  `a an the and or but if so of to in on at by for with from as is are was were be been being it its this that these those
i you he she we they me him her us them my your his our their not no yes do does did have has had will would can could
should just very really about into over than then there here what which who whom when where why how
o os as um uma uns umas e ou mas se de do da dos das em no na nos nas por para com sem que quem como quando onde
eu tu ele ela nós vocês eles elas meu seu sua nosso não sim ser estar foi são era tem tinha vai vou já mais muito`.split(
    /\s+/
  )
);

const FILLERS = new Set("um uh uhm hmm er ah like tipo né então tá ahn eh".split(/\s+/));
const CONNECTORS = new Set(
  "and but so because which that then or also however anyway e mas porque então também".split(
    /\s+/
  )
);
const INTERROG = new Set(
  "why how what who when where which did do does is are can could would should por como quem quando onde qual será".split(
    /\s+/
  )
);
const HOOK_WORDS = new Set(
  `never always only biggest greatest first last secret mystery impossible actually truth wrong
nobody everyone nothing everything million billion imagine wait stop crazy shocking
nunca sempre único maior primeiro último segredo mistério impossível verdade errado ninguém todos nada imagine`.split(
    /\s+/
  )
);

const FOCUS_KEYWORDS: Record<string, Set<string>> = {
  viral: HOOK_WORDS,
  humor: new Set(
    "haha kkk rindo piada engraçado absurdo loucura bizarro meme funny laugh joke crazy".split(
      /\s+/
    )
  ),
  podcast: new Set(
    "história aconteceu lembro episódio entrevista pergunta verdade conta detalhe story happened remember".split(
      /\s+/
    )
  ),
  dicas: new Set(
    "dica passo como fazer segredo método técnica erro evite aprenda funciona tip step how learn".split(
      /\s+/
    )
  ),
  polemicas: new Set(
    "errado mentira polêmica discordo nunca ninguém absurdo verdade contra debate wrong lie never".split(
      /\s+/
    )
  ),
};

const TERMINAL = /[.!?…]["')\]]*$/;

export interface Sentence {
  start: number;
  end: number;
  text: string;
  words: TranscriptWord[];
}

export function tokens(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

export function buildSentences(transcript: Transcript, maxGap = 0.8): Sentence[] {
  const words: TranscriptWord[] = [];
  for (const seg of transcript.segments ?? []) {
    let ws = seg.words ?? [];
    if (ws.length === 0 && seg.text) {
      const parts = seg.text.trim().split(/\s+/).filter(Boolean);
      const dur = (seg.end - seg.start) / Math.max(parts.length, 1);
      ws = parts.map((p, i) => ({
        w: p,
        start: seg.start + i * dur,
        end: seg.start + (i + 1) * dur,
      }));
    }
    words.push(...ws);
  }

  const sents: Sentence[] = [];
  let cur: TranscriptWord[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    cur.push(w);
    const nxt = i + 1 < words.length ? words[i + 1] : null;
    const gap = nxt ? nxt.start - w.end : 99.0;
    if (TERMINAL.test(w.w) || gap > maxGap) {
      sents.push({
        start: cur[0].start,
        end: cur[cur.length - 1].end,
        text: cur.map((x) => x.w).join(" "),
        words: cur,
      });
      cur = [];
    }
  }
  if (cur.length > 0) {
    sents.push({
      start: cur[0].start,
      end: cur[cur.length - 1].end,
      text: cur.map((x) => x.w).join(" "),
      words: cur,
    });
  }
  return sents;
}

function gauss(x: number, mu: number, sigma: number): number {
  return Math.exp(-0.5 * ((x - mu) / sigma) ** 2);
}

export function hookScore(first: string, second = ""): [number, string[]] {
  const text = tokens(first).length >= 6 ? first : `${first} ${second}`.trim();
  const toks = tokens(text);
  let s = 0.0;
  const why: string[] = [];
  if (text.includes("?")) {
    s += 0.45;
    why.push("pergunta no início");
  }
  if (toks.length > 0 && INTERROG.has(toks[0])) {
    s += 0.2;
  }
  if (/\d/.test(text)) {
    s += 0.15;
    why.push("número no gancho");
  }
  if (toks.some((t) => HOOK_WORDS.has(t))) {
    s += 0.25;
    why.push("palavra forte no gancho");
  }
  if (toks.includes("you") || toks.includes("você") || toks.includes("voce")) {
    s += 0.1;
  }
  return [Math.min(s, 1.0), why];
}

function scoreWindow(
  sents: Sentence[],
  prevEnd: number | null,
  nextStart: number | null,
  targetMid: number,
  focus?: string,
  customTerms?: Set<string>
): [number, string[]] {
  const dur = sents[sents.length - 1].end - sents[0].start;
  const text = sents.map((s) => s.text).join(" ");
  const toks = tokens(text);
  if (toks.length < 8) return [0.0, []];

  const speech = sents.reduce((acc, s) => acc + (s.end - s.start), 0);
  const wps = toks.length / Math.max(speech, 1e-6);
  const silenceRatio = Math.max(0.0, 1 - speech / Math.max(dur, 1e-6));

  const [hook, why] = hookScore(sents[0].text, sents.length > 1 ? sents[1].text : "");
  const density = gauss(wps, 2.7, 0.9);
  const content = toks.filter((t) => !STOP.has(t) && !FILLERS.has(t));
  const richness = Math.min(1.0, new Set(content).size / Math.max(toks.length, 1) / 0.45);

  let caps = 0;
  for (const s of sents) {
    for (const w of s.words.slice(1)) {
      if (w.w && w.w[0] === w.w[0].toUpperCase() && w.w[0] !== w.w[0].toLowerCase()) {
        caps++;
      }
    }
  }
  const nums = (text.match(/\d+/g) ?? []).length;
  const entities = Math.min(1.0, ((caps + nums) * 100) / Math.max(toks.length, 1) / 6);
  const filler = toks.filter((t) => FILLERS.has(t)).length / Math.max(toks.length, 1);

  const lastWords = sents[sents.length - 1].words;
  const endsClean =
    lastWords.length > 0 && TERMINAL.test(lastWords[lastWords.length - 1].w) ? 1.0 : 0.3;
  const firstToks = tokens(sents[0].text);
  const startsClean = firstToks.length > 0 && CONNECTORS.has(firstToks[0]) ? 0.4 : 1.0;
  const pauseBefore = prevEnd === null || sents[0].start - prevEnd >= 0.3 ? 1.0 : 0.6;
  const pauseAfter = nextStart === null || nextStart - sents[sents.length - 1].end >= 0.3 ? 1.0 : 0.6;

  const complete = 0.4 * endsClean + 0.3 * startsClean + 0.15 * pauseBefore + 0.15 * pauseAfter;
  const length = gauss(dur, targetMid, Math.max(10, targetMid * 0.45));

  let focusBoost = 0;
  const focusDict = focus ? FOCUS_KEYWORDS[focus] : undefined;
  if (focusDict && toks.some((t) => focusDict.has(t))) {
    focusBoost += 0.12;
    why.push(`foco: ${focus}`);
  }
  if (customTerms && customTerms.size > 0 && toks.some((t) => customTerms.has(t))) {
    focusBoost += 0.18;
    why.push("corresponde ao tema");
  }

  const score =
    0.26 * hook +
    0.14 * density +
    0.12 * richness +
    0.08 * entities +
    0.22 * complete +
    0.12 * length +
    0.06 * (1 - Math.min(silenceRatio * 3, 1)) +
    focusBoost -
    0.25 * Math.min(filler * 6, 1);

  const rating = Math.max(0.0, Math.min(10.0, 10 * (0.18 + 1.05 * score)));
  if (endsClean === 1.0) why.push("termina em fim de frase");
  if (wps >= 2.2 && wps <= 3.3) {
    why.push(`ritmo bom (${wps.toFixed(1)} palavras/s)`);
  }
  return [rating, why];
}

function pickTitle(sents: Sentence[]): string {
  let best = sents[0].text;
  let bestScore = -1.0;
  for (const s of sents.slice(0, 4)) {
    const [h] = hookScore(s.text);
    const n = tokens(s.text).length;
    if (n < 3) continue;
    const sc = h + (n >= 6 && n <= 14 ? 0.3 : 0) + (s === sents[0] ? 0.1 : 0);
    if (sc > bestScore) {
      best = s.text;
      bestScore = sc;
    }
  }
  let t = best.trim().replace(/[.,;:]+$/, "");
  if (t) t = t[0].toUpperCase() + t.slice(1);
  if (t.length > 70) {
    const cut = t.slice(0, 70);
    const sp = cut.lastIndexOf(" ");
    t = (sp > 20 ? cut.slice(0, sp) : cut) + "…";
  }
  return t;
}

function pickHashtags(text: string, n = 3): string[] {
  const counts = new Map<string, number>();
  for (const t of tokens(text)) {
    if (t.length > 4 && !STOP.has(t) && !FILLERS.has(t) && !/^\d+$/.test(t)) {
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([w]) => `#${w}`);
}

export interface SelectedClip {
  start: number;
  end: number;
  score: number;
  title: string;
  description: string;
  hashtags: string[];
  reason: string;
}

export function selectClips(
  transcript: Transcript,
  opts: {
    min_len?: number;
    max_len?: number;
    max_clips?: number;
    min_score?: number;
    trim_start?: number;
    trim_end?: number;
    focus?: string;
    custom_prompt?: string;
  } = {}
): SelectedClip[] {
  const minLen = Math.max(5, opts.min_len ?? 20);
  const rawMax = opts.max_len ?? 75;
  const maxLen = rawMax <= MAX_REEL_SECONDS ? Math.min(rawMax, MAX_REEL_SECONDS - 1.0) : rawMax;
  const maxClips = Math.min(20, Math.max(1, Number(opts.max_clips ?? 8)));
  const minScore = opts.min_score ?? 2.5;
  const targetMid = (minLen + maxLen) / 2;
  const customTerms = new Set(
    tokens(opts.custom_prompt || "").filter((t) => t.length > 2 && !STOP.has(t))
  );

  let sents = buildSentences(transcript);
  if (typeof opts.trim_start === "number" && opts.trim_start > 0) {
    sents = sents.filter((s) => s.end > opts.trim_start!);
  }
  if (typeof opts.trim_end === "number" && opts.trim_end > 0) {
    sents = sents.filter((s) => s.start < opts.trim_end!);
  }
  if (sents.length === 0) return [];
  const total = transcript.duration || sents[sents.length - 1].end || 0;

  type Cand = [number, number, number, string[]];
  const cands: Cand[] = [];
  for (let i = 0; i < sents.length; i++) {
    let best: Cand | null = null;
    for (let j = i; j < sents.length; j++) {
      const dur = sents[j].end - sents[i].start;
      if (dur > maxLen) break;
      if (dur < minLen && j + 1 < sents.length) continue;
      const prevEnd = i > 0 ? sents[i - 1].end : null;
      const nextStart = j + 1 < sents.length ? sents[j + 1].start : null;
      const [sc, why] = scoreWindow(
        sents.slice(i, j + 1),
        prevEnd,
        nextStart,
        targetMid,
        opts.focus,
        customTerms
      );
      if (!best || sc > best[0]) {
        best = [sc, i, j, why];
      }
    }
    if (best) cands.push(best);
  }

  cands.sort((a, b) => b[0] - a[0]);
  const chosen: Cand[] = [];
  for (const c of cands) {
    if (c[0] < minScore || chosen.length >= maxClips) continue;
    const a0 = sents[c[1]].start;
    const a1 = sents[c[2]].end;
    let ok = true;
    for (const d of chosen) {
      const b0 = sents[d[1]].start;
      const b1 = sents[d[2]].end;
      const ov = Math.min(a1, b1) - Math.max(a0, b0);
      if (ov > 0.2 * Math.min(a1 - a0, b1 - b0)) {
        ok = false;
        break;
      }
    }
    if (ok) chosen.push(c);
  }

  const out: SelectedClip[] = chosen.map(([sc, i, j, why]) => {
    const win = sents.slice(i, j + 1);
    const start = Math.max(opts.trim_start ?? 0.0, win[0].start - 0.15);
    const endCap = opts.trim_end && opts.trim_end > start ? opts.trim_end : total;
    const endRaw = win[win.length - 1].end + 0.35;
    const end = endCap ? Math.min(endCap, endRaw) : endRaw;
    const text = win.map((s) => s.text).join(" ");
    const desc = win
      .slice(0, 2)
      .map((s) => s.text)
      .join(" ");
    return {
      start: Math.round(start * 100) / 100,
      end: Math.round(end * 100) / 100,
      score: Math.round(sc * 10) / 10,
      title: pickTitle(win),
      description: desc.slice(0, 160),
      hashtags: pickHashtags(text),
      reason: why.join("; ") || "trecho coeso e completo",
    };
  });

  out.sort((a, b) => b.score - a.score);
  return out;
}
