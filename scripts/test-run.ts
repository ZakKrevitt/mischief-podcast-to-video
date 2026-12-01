/**
 * The smallest real run: one still and one cutaway for the sample episode's first moment.
 *
 *   npm run make-sample              once: voices samples/episode.txt into samples/episode.mp3 (about $0.001)
 *   npm run test-run                 moment 1 of samples/moments.json: one still, one 3 s 480p cutaway
 *   npm run test-run -- --moment 6   another moment
 *
 * About $0.155 (a still about $0.14, a 3 s 480p clip $0.015). It uses the hand-written
 * samples/moments.json, so it needs no transcription or chat call. Cached: a second run is free.
 * Writes media/sample-moment<N>.jpg, .mp4 and .gif and appends the costs to media/runs.jsonl.
 */

import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir } from "node:fs/promises";
import { parseArgs } from "node:util";
import { ledgerTotals, money, seconds } from "../src/lib/store.ts";
import { ffmpeg, makeGif, requireFfmpeg } from "../src/lib/ffmpeg.ts";
import { importMoments, makeCutaways, makeStills, newEpisode } from "../src/app/episode.ts";

if (existsSync(".env")) process.loadEnvFile(".env");
const { values } = parseArgs({ options: { moment: { type: "string", default: "1" }, name: { type: "string", default: "sample" } } });
const n = Number(values.moment);
const started = Date.now();
requireFfmpeg();
if (!existsSync("samples/episode.mp3")) throw new Error("No samples/episode.mp3 yet. Run npm run make-sample first (about $0.001).");

const ep = await newEpisode("samples/episode.mp3", { name: values.name });
await importMoments(ep, "samples/moments.json");
const before = (await ledgerTotals(ep.store.ledger)).usd ?? 0;
const [still] = await makeStills(ep, { moments: [n] });
const [clip] = await makeCutaways(ep, { moments: [n], duration: 3, resolution: "480p" });
if (clip?.state !== "completed" || !clip.path) throw new Error(`The cutaway did not finish (${clip?.state}): ${clip?.error ?? ""}`);

await mkdir("media", { recursive: true });
const base = `media/${values.name}-moment${n}`;
ffmpeg(["-i", still!, "-vf", "scale=1280:-2", "-q:v", "3", `${base}.jpg`]);
await copyFile(clip.path, `${base}.mp4`);
makeGif(clip.path, `${base}.gif`, { width: 480, fps: 12 });
const after = await ledgerTotals(ep.store.ledger);
const line = { at: new Date().toISOString(), run: "test-run", moment: n, costUsd: after.usd === null ? null : Math.round((after.usd - before) * 1e6) / 1e6, byKind: after.byKind, wallTimeMs: Date.now() - started };
await appendFile("media/runs.jsonl", JSON.stringify(line) + "\n");
console.log(`\n${base}.jpg, .mp4 and .gif written. This run ${money(line.costUsd)}, ${seconds(line.wallTimeMs)}.`);
console.log(`The rest: npm run stills -- ${ep.name}, cutaways, then assemble (transcribe and intro make it complete).`);
