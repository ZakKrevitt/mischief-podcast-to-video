/**
 * episode.ts: the steps, each one a separate command.
 *
 *   transcribe  the episode, in chunks, with segment and word timestamps -> transcript.json
 *   moments     a chat model picks 6 to 10 key moments -> moments.json (edit it freely)
 *   stills      one 16:9 illustration per moment
 *   cutaways    one mischief clip per moment
 *   intro       a ~10 s intro script (intro.json, editable), then voiced
 *   assemble    ffmpeg: intro, then the full episode audio with cutaways at their
 *               timestamps and the title card between them, plus captions
 *
 * Files live in runs/<name>/. state.json holds only the user's choices (still
 * variants, the art). Every paid output is cached by the hash of its inputs.
 */

import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { estimateCostUsd, type Duration, type Resolution } from "../mischief.ts";
import { chatJson, image, speech, transcribe, type Transcript } from "../lib/openrouter.ts";
import { Store, fileSha, hashOf, ledgerTotals, money, writeAtomic } from "../lib/store.ts";
import { makeClips, type ClipSpec } from "../lib/clips.ts";
import {
  colorVideo, concatAudio, concatVideos, ffmpeg, fitVideo, makeGif, mux, probeDuration, requireFfmpeg, stillVideo, toWav, withTempDir,
} from "../lib/ffmpeg.ts";
import { cuesFor, fromText, toSrt } from "../lib/captions.ts";
import { formatFromExt } from "../lib/audio.ts";
import { estimateUsd } from "../lib/prices.ts";
import { assertName, freeName, projectDir } from "../lib/project.ts";
import { config } from "./config.ts";
import {
  chunkPlan, hasTimestamps, introMessages, layout, mergeTranscripts, momentsMessages, stillPrompt, transcriptLines, validateMoments,
  type Chunk, type Moments,
} from "./moments.ts";

export interface State {
  variants: Record<string, number>;
  /** Episode art for the title card, inside the project folder. */
  art?: string;
}

export interface Episode {
  name: string;
  dir: string;
  audio: string;
  duration: number;
  state: State;
  store: Store;
  log: (line: string) => void;
}

export async function newEpisode(audio: string, opts: { name?: string; log?: (l: string) => void } = {}): Promise<Episode> {
  if (!existsSync(audio)) throw new Error(`No audio file at ${audio}.`);
  const name = opts.name ?? freeName(basename(audio, extname(audio)));
  assertName(name);
  const dir = projectDir(name);
  await mkdir(dir, { recursive: true });
  const existing = (await readdir(dir)).find((x) => /^episode\.(mp3|wav|m4a|aac|flac|ogg|opus|webm)$/i.test(x));
  if (existing) {
    // Never mix two recordings in one folder: its transcript, moments and clips belong to the first.
    if ((await fileSha(join(dir, existing))) !== (await fileSha(audio)))
      throw new Error(`An episode called ${name} already exists with different audio. Pick a new --name, or delete ${dir} to start over.`);
  } else await copyFile(audio, join(dir, `episode${extname(audio).toLowerCase() || ".mp3"}`));
  if (!existsSync(join(dir, "state.json"))) await writeAtomic(join(dir, "state.json"), JSON.stringify({ variants: {} }, null, 2));
  return openEpisode(name, opts.log);
}

export async function openEpisode(name: string, log: (l: string) => void = console.log): Promise<Episode> {
  assertName(name);
  const dir = projectDir(name);
  const file = existsSync(dir) ? (await readdir(dir)).find((x) => /^episode\.(mp3|wav|m4a|aac|flac|ogg|opus|webm)$/i.test(x)) : undefined;
  if (!file) throw new Error(`No episode called ${name}. Start one with npm run transcribe -- <audio file>.`);
  const audio = join(dir, file);
  const state: State = existsSync(join(dir, "state.json")) ? JSON.parse(await readFile(join(dir, "state.json"), "utf8")) : { variants: {} };
  return { name, dir, audio, duration: probeDuration(audio), state, store: new Store(dir, log), log };
}

const saveState = (ep: Episode) => writeAtomic(join(ep.dir, "state.json"), JSON.stringify(ep.state, null, 2) + "\n");

// 1. Transcribe

export function estimateTranscript(ep: Episode) {
  return estimateUsd(config.transcribeModel, { seconds: ep.duration });
}

async function transcribeChunk(ep: Episode, chunk: Chunk, tmp: string): Promise<Transcript> {
  const file = join(tmp, `chunk-${chunk.start}-${chunk.length}.mp3`);
  // Mono 16 kHz at 48 kbps: 10 minutes is about 3.6 MB, well under the 25 MB upload cap.
  ffmpeg(["-ss", chunk.start.toFixed(3), "-t", chunk.length.toFixed(3), "-i", ep.audio, "-ac", "1", "-ar", "16000", "-b:a", "48k", file]);
  const bytes = new Uint8Array(await readFile(file));
  const label = `transcribe ${fmt(chunk.start)} to ${fmt(chunk.start + chunk.length)}`;
  const { value } = await ep.store.json("transcript", label, { kind: "transcript", model: config.transcribeModel, audio: await fileSha(ep.audio), start: chunk.start, length: chunk.length }, () =>
    transcribe({ model: config.transcribeModel, audio: bytes, format: formatFromExt("mp3"), seconds: chunk.length }, { title: config.title }),
    estimateUsd(config.transcribeModel, { seconds: chunk.length }),
  );
  return value;
}

/**
 * Transcribes in chunks of `chunkSeconds` (default 10 minutes) and offsets the
 * timestamps. A chunk that comes back with no timestamps is transcribed again in
 * 60 s pieces, so every line is placed to within a minute.
 */
export async function transcribeEpisode(ep: Episode, opts: { chunkSeconds?: number } = {}): Promise<Transcript> {
  requireFfmpeg();
  const parts: { chunk: Chunk; transcript: Transcript }[] = [];
  await withTempDir(async (tmp) => {
    for (const chunk of chunkPlan(ep.duration, opts.chunkSeconds ?? 600)) {
      const t = await transcribeChunk(ep, chunk, tmp);
      if (hasTimestamps(t) || chunk.length <= 60) {
        parts.push({ chunk, transcript: t });
        continue;
      }
      ep.log(`  no timestamps came back for ${fmt(chunk.start)}; transcribing it again in 60 s pieces`);
      for (const sub of chunkPlan(chunk.length, 60)) {
        const piece = { start: chunk.start + sub.start, length: sub.length };
        parts.push({ chunk: piece, transcript: await transcribeChunk(ep, piece, tmp) });
      }
    }
  });
  const merged = mergeTranscripts(parts);
  merged.duration = ep.duration;
  await writeAtomic(join(ep.dir, "transcript.json"), JSON.stringify(merged, null, 2) + "\n");
  ep.log(`transcript.json: ${merged.text.split(/\s+/).filter(Boolean).length} words, ${merged.segments.length} segments, ${merged.words.length} timed words.`);
  return merged;
}

export async function loadTranscript(ep: Episode): Promise<Transcript> {
  const file = join(ep.dir, "transcript.json");
  if (!existsSync(file)) throw new Error(`No transcript yet. Run: npm run transcribe -- ${ep.name}`);
  return JSON.parse(await readFile(file, "utf8")) as Transcript;
}

// 2. Moments

export async function pickMoments(ep: Episode, opts: { count?: number; style?: string } = {}): Promise<Moments> {
  const t = await loadTranscript(ep);
  const count = opts.count ?? 8;
  if (count < 1 || count > 20) throw new Error("--count must be 1 to 20.");
  const style = opts.style ?? config.style;
  const lines = transcriptLines(t);
  if (lines.length === 0) throw new Error("The transcript is empty.");
  const { value } = await ep.store.json("moments", "moments", { kind: "moments", model: config.chatModel, lines, count, style }, () =>
    chatJson({ model: config.chatModel, messages: momentsMessages(lines, count, style) }, { title: config.title }),
  );
  const m = validateMoments({ ...(value as object), style }, ep.duration, style);
  await writeAtomic(join(ep.dir, "moments.json"), JSON.stringify(m, null, 2) + "\n");
  ep.log(`moments.json: "${m.title}", ${m.moments.length} moments. Edit it, then: npm run stills -- ${ep.name}`);
  return m;
}

export async function loadMoments(ep: Episode): Promise<Moments> {
  const file = join(ep.dir, "moments.json");
  if (!existsSync(file)) throw new Error(`No moments yet. Run: npm run moments -- ${ep.name}`);
  return validateMoments(JSON.parse(await readFile(file, "utf8")), ep.duration, config.style);
}

/** Starts from moments you wrote yourself (no transcription or chat call needed for stills and cutaways). */
export async function importMoments(ep: Episode, file: string): Promise<Moments> {
  const m = validateMoments(JSON.parse(await readFile(file, "utf8")), ep.duration, config.style);
  await writeAtomic(join(ep.dir, "moments.json"), JSON.stringify(m, null, 2) + "\n");
  return m;
}

export function momentNumbers(m: Moments, only?: number[]): number[] {
  const all = m.moments.map((_, i) => i + 1);
  if (!only?.length) return all;
  for (const n of only) if (!all.includes(n)) throw new Error(`There is no moment ${n}; there are ${all.length}.`);
  return only;
}

// 3. Stills and cutaways

const stillInputs = (ep: Episode, m: Moments, n: number) => ({ kind: "still", model: config.imageModel, prompt: stillPrompt(m, m.moments[n - 1]!), variant: ep.state.variants[n] ?? 1 });

export async function stillPath(ep: Episode, m: Moments, n: number): Promise<string | null> {
  const e = await ep.store.entry(stillInputs(ep, m, n));
  return e?.file ? join(ep.store.cacheDir, e.file) : null;
}

export async function makeStills(ep: Episode, opts: { moments?: number[]; again?: boolean } = {}): Promise<string[]> {
  const m = await loadMoments(ep);
  const nums = momentNumbers(m, opts.moments);
  if (opts.again) {
    if (!opts.moments?.length) throw new Error("--again needs --moment: say which still to make again.");
    for (const n of nums) ep.state.variants[n] = (ep.state.variants[n] ?? 1) + 1;
    await saveState(ep);
  }
  const out: string[] = [];
  for (const n of nums) {
    const inputs = stillInputs(ep, m, n);
    out.push((await ep.store.file("still", `moment ${n} still`, inputs, () => image({ model: config.imageModel, prompt: inputs.prompt }, { title: config.title }), estimateUsd(config.imageModel, { images: 1 }))).path);
  }
  return out;
}

async function cutawaySpecs(ep: Episode, m: Moments, nums: number[], duration: Duration, resolution: Resolution): Promise<ClipSpec[]> {
  const specs: ClipSpec[] = [];
  for (const n of nums) {
    const still = await stillPath(ep, m, n);
    if (!still) throw new Error(`Moment ${n} has no still for its current prompt. Run: npm run stills -- ${ep.name} --moment ${n}`);
    specs.push({ image: still, prompt: m.moments[n - 1]!.motion, duration, resolution, take: 1, label: `moment ${n} cutaway` });
  }
  return specs;
}

export const estimateCutaways = (n: number, duration: Duration, resolution: Resolution) => n * estimateCostUsd(duration, resolution);

export async function makeCutaways(ep: Episode, opts: { moments?: number[]; duration?: Duration; resolution?: Resolution; retryFailed?: boolean } = {}) {
  const m = await loadMoments(ep);
  const specs = await cutawaySpecs(ep, m, momentNumbers(m, opts.moments), opts.duration ?? 5, opts.resolution ?? "480p");
  return makeClips(ep.store, specs, { log: ep.log, retryFailed: opts.retryFailed });
}

/** The newest finished cutaway for moment n with its current still and motion, at any length or resolution. */
export async function cutawayPath(ep: Episode, m: Moments, n: number): Promise<string | null> {
  const still = await stillPath(ep, m, n);
  if (!still) return null;
  const sha = await fileSha(still);
  for (const duration of [5, 3] as const) {
    for (const resolution of ["720p", "480p"] as const) {
      const mp4 = join(ep.store.cacheDir, `${hashOf({ model: "tbc/mischief-1", image: sha, prompt: m.moments[n - 1]!.motion, duration, resolution, take: 1 })}.mp4`);
      if (existsSync(mp4)) return mp4;
    }
  }
  return null;
}

// 4. Intro

export async function makeIntro(ep: Episode, opts: { seconds?: number } = {}): Promise<{ text: string; path: string; seconds: number }> {
  const file = join(ep.dir, "intro.json");
  let text: string;
  if (existsSync(file)) {
    text = String(JSON.parse(await readFile(file, "utf8")).intro ?? "").trim();
    if (!text) throw new Error(`${file} has no "intro" text.`);
  } else {
    const m = await loadMoments(ep);
    const lines = transcriptLines(await loadTranscript(ep));
    const seconds = opts.seconds ?? 10;
    const { value } = await ep.store.json("intro", "intro script", { kind: "intro", model: config.chatModel, title: m.title, lines: lines.slice(0, 80), seconds }, () =>
      chatJson<{ intro: string }>({ model: config.chatModel, messages: introMessages(m.title, lines, seconds) }, { title: config.title }),
    );
    text = String(value.intro ?? "").trim();
    if (!text) throw new Error("The chat model wrote no intro. Write one yourself in intro.json as {\"intro\": \"...\"}.");
    await writeAtomic(file, JSON.stringify({ intro: text }, null, 2) + "\n");
  }
  const { path } = await ep.store.file("voice", "intro voice", { kind: "voice", model: config.speechModel, voice: config.voice, text }, () =>
    speech({ model: config.speechModel, input: text, voice: config.voice }, { title: config.title }),
    estimateUsd(config.speechModel, { characters: text.length }),
  );
  return { text, path, seconds: probeDuration(path) };
}

async function cachedIntro(ep: Episode): Promise<{ text: string; path: string; seconds: number } | null> {
  const file = join(ep.dir, "intro.json");
  if (!existsSync(file)) return null;
  const text = String(JSON.parse(await readFile(file, "utf8")).intro ?? "").trim();
  const e = await ep.store.entry({ kind: "voice", model: config.speechModel, voice: config.voice, text });
  if (!e?.file) return null;
  const path = join(ep.store.cacheDir, e.file);
  return { text, path, seconds: probeDuration(path) };
}

// 5. Assemble

export async function setArt(ep: Episode, art: string): Promise<void> {
  if (!existsSync(art)) throw new Error(`No image at ${art}.`);
  const name = `art${extname(art).toLowerCase()}`;
  await copyFile(art, join(ep.dir, name));
  ep.state.art = name;
  await saveState(ep);
}

/**
 * Writes episode.mp4 (and .srt): the voiced intro over the title card, then the whole
 * episode audio with each cutaway at its moment and the card between them.
 * Missing cutaways show the card, so a partial run still assembles.
 */
export async function assemble(ep: Episode, opts: { burn?: boolean; maxCutaway?: number; gif?: boolean } = {}) {
  requireFfmpeg();
  const m = await loadMoments(ep);
  const t = existsSync(join(ep.dir, "transcript.json")) ? await loadTranscript(ep) : null;
  const intro = await cachedIntro(ep);
  if (!intro) ep.log(`No voiced intro yet (npm run intro -- ${ep.name}); assembling without one.`);
  const out = join(ep.dir, "episode.mp4");
  const srt = join(ep.dir, "episode.srt");
  let burned = false;
  let missing = 0;
  await withTempDir(async (tmp) => {
    const card = await titleCard(ep, m, tmp);
    const videos: string[] = [];
    const introLen = intro ? Math.round((intro.seconds + 0.6) * 24) / 24 : 0;
    if (intro) videos.push(stillVideo(card, introLen, join(tmp, "intro.mp4"), { push: true }));
    const spans = layout(ep.duration, m.moments, opts.maxCutaway ?? 15);
    let prev = 0;
    for (const [i, s] of spans.entries()) {
      const end = Math.round(s.end * 24) / 24;
      const len = end - prev;
      prev = end;
      if (len <= 0) continue;
      const clip = s.kind === "cutaway" ? await cutawayPath(ep, m, s.moment! + 1) : null;
      if (s.kind === "cutaway" && !clip) missing++;
      videos.push(clip ? fitVideo(clip, len, join(tmp, `p${i}.mp4`), "pingpong") : stillVideo(card, len, join(tmp, `p${i}.mp4`)));
    }
    const picture = concatVideos(videos, join(tmp, "picture.mp4"), tmp);
    const episodeWav = toWav(ep.audio, join(tmp, "episode.wav"));
    const audio = intro ? concatAudio([toWav(intro.path, join(tmp, "intro.wav"), introLen - intro.seconds), episodeWav], join(tmp, "audio.wav"), tmp) : episodeWav;
    const cues = [...(intro ? fromText(intro.text, intro.seconds) : []), ...(t ? cuesFor(t, ep.duration, introLen) : [])];
    await writeFile(srt, toSrt(cues));
    burned = mux(picture, audio, out, { srt: cues.length ? srt : undefined, burn: opts.burn }).burned;
  });
  if (missing) ep.log(`${missing} moment(s) had no cutaway yet and show the title card. Run: npm run cutaways -- ${ep.name}`);
  const secs = probeDuration(out);
  ep.log(`\n${out}: ${fmt(secs)}, ${m.moments.length} cutaways. Captions ${burned ? "burned in" : `as a subtitle track and ${srt}`}.`);
  if (opts.gif) ep.log(`GIF: ${makeGif(out, join(ep.dir, "episode.gif"), { width: 480, seconds: Math.min(12, secs) })}`);
  return { video: out, srt, seconds: secs, burned };
}

/** The episode art if given, else the first still, darkened and softened so it reads as a backdrop. */
async function titleCard(ep: Episode, m: Moments, tmp: string): Promise<string> {
  const out = join(tmp, "card.png");
  const src = ep.state.art ? join(ep.dir, ep.state.art) : await stillPath(ep, m, 1);
  if (!src) {
    const v = colorVideo(1, join(tmp, "card.mp4"));
    ffmpeg(["-i", v, "-frames:v", "1", out]);
    return out;
  }
  const soften = ep.state.art ? "" : ",gblur=sigma=18,eq=brightness=-0.18:saturation=0.8";
  ffmpeg(["-i", src, "-vf", `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720${soften}`, "-frames:v", "1", out]);
  return out;
}

// Status

export async function status(ep: Episode): Promise<string[]> {
  const lines = [`${ep.name}: ${fmt(ep.duration)} of audio`];
  lines.push(`  transcript: ${existsSync(join(ep.dir, "transcript.json")) ? "yes" : "no"}`);
  if (existsSync(join(ep.dir, "moments.json"))) {
    const m = await loadMoments(ep);
    for (const n of momentNumbers(m)) {
      const mo = m.moments[n - 1]!;
      lines.push(`  moment ${n} (${fmt(mo.start)} to ${fmt(mo.end)}): still ${(await stillPath(ep, m, n)) ? "yes" : "no"}, cutaway ${(await cutawayPath(ep, m, n)) ? "yes" : "no"}. ${mo.summary}`);
    }
  } else lines.push("  moments: none yet");
  lines.push(`  intro: ${(await cachedIntro(ep)) ? "voiced" : existsSync(join(ep.dir, "intro.json")) ? "written, not voiced" : "no"}`);
  const t = await ledgerTotals(ep.store.ledger);
  lines.push(`  spent so far: ${money(t.usd)} over ${t.calls} paid calls (${Object.entries(t.byKind).map(([k, v]) => `${k} ${money(v)}`).join(", ") || "none"})`);
  return lines;
}

export const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
