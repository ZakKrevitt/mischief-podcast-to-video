/**
 * moments.ts: the pure parts of the pipeline, with no I/O: how the episode is cut
 * into chunks for transcription, how chunk transcripts merge back, the prompt that
 * picks the key moments, the checks on them, and the layout of the final video.
 */

import type { Segment, Transcript, Word } from "../lib/openrouter.ts";

// Transcription chunks

export interface Chunk {
  start: number;
  length: number;
}

/** Splits `duration` seconds into chunks of at most `size` seconds; a short tail joins the chunk before it. */
export function chunkPlan(duration: number, size: number): Chunk[] {
  if (!(duration > 0)) throw new Error("The episode has no length.");
  if (!(size >= 10)) throw new Error("Chunks must be at least 10 s.");
  const chunks: Chunk[] = [];
  for (let t = 0; t < duration; t += size) chunks.push({ start: t, length: Math.min(size, duration - t) });
  if (chunks.length > 1 && chunks.at(-1)!.length < 5) {
    const tail = chunks.pop()!;
    chunks.at(-1)!.length += tail.length;
  }
  return chunks;
}

export const hasTimestamps = (t: Transcript) => t.segments.length > 0 || t.words.length > 0;

/**
 * Joins chunk transcripts into one, moving every timestamp by its chunk's start.
 * A chunk with no timestamps becomes one segment spanning the chunk, which is why
 * the fallback transcribes in 60 s chunks: the time is then right to within a minute.
 */
export function mergeTranscripts(parts: { chunk: Chunk; transcript: Transcript }[]): Transcript {
  const segments: Segment[] = [];
  const words: Word[] = [];
  const text: string[] = [];
  for (const { chunk, transcript } of parts) {
    const o = chunk.start;
    if (transcript.text) text.push(transcript.text);
    if (!hasTimestamps(transcript)) {
      if (transcript.text) segments.push({ start: o, end: o + chunk.length, text: transcript.text });
      continue;
    }
    segments.push(...transcript.segments.map((s) => ({ start: s.start + o, end: s.end + o, text: s.text })));
    words.push(...transcript.words.map((w) => ({ word: w.word, start: w.start + o, end: w.end + o })));
  }
  const duration = parts.length ? parts.at(-1)!.chunk.start + parts.at(-1)!.chunk.length : 0;
  return { text: text.join(" "), segments, words, duration };
}

/**
 * Lines for the chat model: the transcript's segments, plus 20 s windows of any words
 * no segment covers (a chunk that came back with words only), in time order.
 */
export function transcriptLines(t: Transcript): string[] {
  const stamp = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const loose = t.words.filter((w) => !t.segments.some((s) => w.start < s.end && w.end > s.start));
  let segs = [...t.segments];
  if (loose.length > 0) {
    let cur: Word[] = [];
    for (const w of loose) {
      if (cur.length && w.start - cur[0]!.start > 20) {
        segs.push({ start: cur[0]!.start, end: cur.at(-1)!.end, text: cur.map((x) => x.word).join(" ") });
        cur = [];
      }
      cur.push(w);
    }
    if (cur.length) segs.push({ start: cur[0]!.start, end: cur.at(-1)!.end, text: cur.map((x) => x.word).join(" ") });
    segs.sort((a, b) => a.start - b.start);
  }
  return segs.map((s) => `[${stamp(s.start)} = ${s.start.toFixed(1)}s to ${s.end.toFixed(1)}s] ${s.text}`);
}

// Key moments

export interface Moment {
  /** Seconds into the episode. */
  start: number;
  end: number;
  summary: string;
  /** What the cutaway still shows: the idea, never the speakers. */
  image: string;
  /** What moves in the cutaway. */
  motion: string;
}

export interface Moments {
  title: string;
  /** The look of every still. */
  style: string;
  moments: Moment[];
}

export function momentsMessages(lines: string[], count: number, style: string) {
  return [
    {
      role: "system" as const,
      content: [
        "You pick the key moments of a podcast episode for a video edit. Each moment gets an illustrated cutaway.",
        "Reply with one JSON object and nothing else:",
        '{"title": string, "moments": [{"start": seconds, "end": seconds, "summary": string, "image": string, "motion": string}]}',
        "Rules:",
        `- ${count} moments, in time order, not overlapping, each 10 to 120 seconds long, spread across the episode.`,
        "- start and end are seconds taken from the transcript's timestamps.",
        "- summary: one line saying what is said.",
        "- image: a 16:9 illustration of the idea being discussed, as a wide scene with room to move. Never the hosts or guests, never a real person's likeness, no text or lettering.",
        "- motion: one sentence: the camera move and what moves in the scene. The video model keeps the framing, so no cuts.",
        "- title: a short title for the episode.",
      ].join("\n"),
    },
    { role: "user" as const, content: `The look of every image (do not repeat it in image): ${style}\n\nTranscript:\n${lines.join("\n")}` },
  ];
}

/** Checks moments from the model or a hand edit, clamps them to the episode, and sorts them. */
export function validateMoments(m: unknown, duration: number, style: string): Moments {
  const errors: string[] = [];
  const x = m as Moments;
  if (!x || typeof x !== "object" || !Array.isArray(x.moments)) throw new Error("moments.json needs a moments list.");
  const out: Moment[] = [];
  x.moments.forEach((mo, i) => {
    const n = i + 1;
    const start = Number(mo?.start);
    const end = Number(mo?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) errors.push(`moment ${n}: start and end must be seconds with end after start`);
    else if (start >= duration) errors.push(`moment ${n}: starts at ${start} s, after the episode ends (${duration.toFixed(1)} s)`);
    for (const key of ["image", "motion"] as const) if (typeof mo?.[key] !== "string" || !mo[key].trim()) errors.push(`moment ${n}: ${key} is missing`);
    if (errors.length === 0) out.push({ start: Math.max(0, start), end: Math.min(duration, end), summary: String(mo.summary ?? ""), image: mo.image, motion: mo.motion });
  });
  if (errors.length) throw new Error(`moments.json has problems:\n- ${errors.join("\n- ")}`);
  out.sort((a, b) => a.start - b.start);
  for (let i = 1; i < out.length; i++) if (out[i]!.start < out[i - 1]!.end) out[i - 1]!.end = out[i]!.start;
  return { title: typeof x.title === "string" && x.title.trim() ? x.title : "Episode", style: typeof x.style === "string" && x.style.trim() ? x.style : style, moments: out.filter((mo) => mo.end - mo.start >= 1) };
}

export const stillPrompt = (m: Moments, mo: Moment) => `${m.style.trim().replace(/\.$/, "")}. ${mo.image.trim()} Wide 16:9 frame. No text, no lettering, no logos, no real people.`;

// Intro

export function introMessages(title: string, lines: string[], seconds: number) {
  return [
    {
      role: "system" as const,
      content: `Write a spoken intro for a podcast episode's video, about ${seconds} seconds long (about ${Math.round(seconds * 2.5)} words). Hook the viewer with the most interesting idea in the episode. Do not name the hosts or guests. Reply with one JSON object: {"intro": string}.`,
    },
    { role: "user" as const, content: `Episode: ${title}\n\nTranscript (excerpt):\n${lines.slice(0, 80).join("\n")}` },
  ];
}

// Layout

export interface Span {
  start: number;
  end: number;
  kind: "card" | "cutaway";
  /** Index into moments for a cutaway. */
  moment?: number;
}

/**
 * The episode's picture: a cutaway at each moment, the title card everywhere else.
 * A cutaway runs at most `maxCutaway` seconds (looped back and forth when the moment
 * is longer than the clip), then the card takes over, so a long moment does not
 * sit on one 5 s loop for minutes.
 */
export function layout(duration: number, moments: Moment[], maxCutaway = 15): Span[] {
  const spans: Span[] = [];
  let t = 0;
  moments.forEach((m, i) => {
    const start = Math.max(t, m.start);
    const end = Math.min(m.end, start + maxCutaway, duration);
    if (end - start < 1) return;
    if (start > t) spans.push({ start: t, end: start, kind: "card" });
    spans.push({ start, end, kind: "cutaway", moment: i });
    t = end;
  });
  if (duration > t) spans.push({ start: t, end: duration, kind: "card" });
  return spans;
}
