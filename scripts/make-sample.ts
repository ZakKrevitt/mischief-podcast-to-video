/**
 * Voices samples/episode.txt (a short made-up two-host episode) into samples/episode.mp3,
 * so the kit has an episode nobody else owns. One speech call per line.
 *
 *   npm run make-sample            hexgrad/kokoro-82m, about $0.001 for the whole script
 *
 * Set MISCHIEF_SAMPLE_SPEECH_MODEL to use another model; the voice ids in episode.txt
 * must then be that model's (GET /api/v1/audio/speech/models/<author>/<slug>).
 * Cached: a second run is free.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { speech } from "../src/lib/openrouter.ts";
import { Store, ledgerTotals, money } from "../src/lib/store.ts";
import { concatAudio, ffmpeg, probeDuration, requireFfmpeg, toWav, withTempDir } from "../src/lib/ffmpeg.ts";
import { estimateUsd } from "../src/lib/prices.ts";
import { RUNS_DIR } from "../src/lib/project.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
requireFfmpeg();
const model = process.env.MISCHIEF_SAMPLE_SPEECH_MODEL ?? "hexgrad/kokoro-82m";
const lines = (await readFile("samples/episode.txt", "utf8"))
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith("#"))
  .map((l) => {
    const i = l.indexOf(":");
    if (i < 1) throw new Error(`Each line is "voice: text". Got: ${l}`);
    return { voice: l.slice(0, i).trim(), text: l.slice(i + 1).trim() };
  });
const chars = lines.reduce((a, l) => a + l.text.length, 0);
console.log(`${lines.length} lines, ${chars} characters with ${model}, about ${money(estimateUsd(model, { characters: chars }))}.`);

const store = new Store(join(RUNS_DIR, "_sample-voice"));
const files: string[] = [];
for (const [i, l] of lines.entries()) {
  const { path } = await store.file("voice", `line ${i + 1} (${l.voice})`, { kind: "voice", model, voice: l.voice, text: l.text }, () =>
    speech({ model, input: l.text, voice: l.voice }, { title: "mischief-podcast-to-video" }),
    estimateUsd(model, { characters: l.text.length }),
  );
  files.push(path);
}
await withTempDir(async (tmp) => {
  const wavs = files.map((f, i) => toWav(f, join(tmp, `l${i}.wav`), 0.35));
  const all = concatAudio(wavs, join(tmp, "all.wav"), tmp);
  ffmpeg(["-i", all, "-ac", "1", "-c:a", "libmp3lame", "-b:a", "96k", "samples/episode.mp3"]);
});
const t = await ledgerTotals(store.ledger);
console.log(`samples/episode.mp3: ${probeDuration("samples/episode.mp3").toFixed(1)} s. Spent on the sample so far: ${money(t.usd)}.`);
