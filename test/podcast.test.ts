// Offline tests: the pure timing helpers, and the whole pipeline against the fake
// OpenRouter with a generated test episode, including the real ffmpeg assembly.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFake, useFake, type Fake } from "./fake-openrouter.ts";

const runs = await mkdtemp(join(tmpdir(), "pod-runs-"));
process.env.MISCHIEF_RUNS_DIR = runs;
const ep = await import("../src/app/episode.ts");
const { chunkPlan, mergeTranscripts, validateMoments, layout, transcriptLines } = await import("../src/app/moments.ts");
const { ledgerTotals } = await import("../src/lib/store.ts");
const { probeDuration } = await import("../src/lib/ffmpeg.ts");

const audio = join(runs, "test-episode.mp3");
spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=180:sample_rate=44100", "-t", "130", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k", audio]);

const momentsAnswer = {
  title: "Test episode",
  moments: [
    { start: 5, end: 30, summary: "one", image: "a lighthouse on a cliff", motion: "waves roll in" },
    { start: 40, end: 45, summary: "two", image: "a field of wind turbines", motion: "blades turn" },
    { start: 100, end: 200, summary: "three", image: "a night sky over a desert", motion: "stars wheel overhead" },
  ],
};
let fake: Fake;
const quiet = () => {};
before(async () => {
  fake = await startFake({
    chat: (body) => (String(body.messages[0].content).includes("spoken intro") ? { intro: "Today: lighthouses, wind and stars." } : momentsAnswer),
  });
  useFake(fake);
});
after(() => fake.close());

test("chunkPlan covers the audio and folds a short tail into the last chunk", () => {
  assert.deepEqual(chunkPlan(130, 60), [{ start: 0, length: 60 }, { start: 60, length: 60 }, { start: 120, length: 10 }]);
  assert.deepEqual(chunkPlan(122, 60), [{ start: 0, length: 60 }, { start: 60, length: 62 }]);
  assert.throws(() => chunkPlan(10, 5), /at least 10 s/);
});

test("mergeTranscripts offsets timestamps; a chunk without them becomes one segment", () => {
  const m = mergeTranscripts([
    { chunk: { start: 0, length: 60 }, transcript: { text: "a b", segments: [{ start: 1, end: 2, text: "a b" }], words: [{ word: "a", start: 1, end: 1.5 }] } },
    { chunk: { start: 60, length: 60 }, transcript: { text: "c", segments: [], words: [] } },
  ]);
  assert.deepEqual(m.segments, [{ start: 1, end: 2, text: "a b" }, { start: 60, end: 120, text: "c" }]);
  assert.equal(m.words[0]!.start, 1);
  assert.equal(m.text, "a b c");
});

test("transcriptLines keeps a words-only chunk next to segment chunks", () => {
  const lines = transcriptLines({ text: "", duration: 120, segments: [{ start: 60, end: 120, text: "second minute" }], words: [{ word: "first", start: 1, end: 1.4 }, { word: "minute", start: 1.5, end: 2 }] });
  assert.deepEqual(lines.map((l) => l.replace(/^\[[^\]]*\] /, "")), ["first minute", "second minute"]);
});

test("validateMoments clamps, sorts, trims overlaps and names problems", () => {
  const v = validateMoments({ moments: [
    { start: 50, end: 300, image: "x", motion: "y" },
    { start: 10, end: 60, image: "x", motion: "y" },
  ] }, 120, "style");
  assert.deepEqual(v.moments.map((m) => [m.start, m.end]), [[10, 50], [50, 120]]);
  assert.equal(v.style, "style");
  assert.throws(() => validateMoments({ moments: [{ start: 200, end: 210, image: "x", motion: "" }] }, 120, "s"), /after the episode ends[\s\S]*motion is missing/);
});

test("layout puts cutaways at their moments, capped, with the card between", () => {
  const spans = layout(130, momentsAnswer.moments.map((m) => ({ ...m, end: Math.min(m.end, 130) })), 15);
  assert.deepEqual(spans.map((s) => [s.kind, s.start, s.end]), [
    ["card", 0, 5], ["cutaway", 5, 20], ["card", 20, 40], ["cutaway", 40, 45], ["card", 45, 100], ["cutaway", 100, 115], ["card", 115, 130],
  ]);
  assert.equal(spans.reduce((a, s) => a + s.end - s.start, 0), 130);
});

test("the whole pipeline: transcribe, moments, stills, cutaways, intro, assemble", async () => {
  const e = await ep.newEpisode(audio, { name: "e2e", log: quiet });
  const t0 = fake.calls("/api/v1/audio/transcriptions");
  const t = await ep.transcribeEpisode(e, { chunkSeconds: 60 });
  assert.equal(fake.calls("/api/v1/audio/transcriptions") - t0, 3);
  assert.deepEqual(t.words.filter((w) => w.word === "Hello").map((w) => w.start), [0, 60, 120]);
  const sent = fake.requests.filter((r) => r.path === "/api/v1/audio/transcriptions").at(-1)!.body;
  assert.equal(sent.input_audio.format, "mp3");
  assert.equal(sent.response_format, "verbose_json");
  assert.match(transcriptLines(t)[0]!, /^\[0:00 = 0\.0s to 2\.8s\] Hello/);

  const m = await ep.pickMoments(e, { count: 3 });
  assert.equal(m.moments.length, 3);
  assert.equal(m.moments[2]!.end, e.duration, "clamped to the episode");

  await ep.makeStills(e);
  const imagePrompt = fake.requests.filter((r) => r.body?.modalities?.includes("image")).at(-1)!.body.messages[0].content;
  assert.match(imagePrompt, /risograph[\s\S]*night sky over a desert[\s\S]*no real people/);

  // Only two cutaways first: the third moment must show the card, and assembly still works.
  await ep.makeCutaways(e, { moments: [1, 2] });
  const intro = await ep.makeIntro(e);
  assert.equal(intro.text, "Today: lighthouses, wind and stars.");
  const out = await ep.assemble(e);
  const expected = Math.round((intro.seconds + 0.6) * 24) / 24 + e.duration;
  assert.ok(Math.abs(out.seconds - expected) < 0.2, `${out.seconds} vs ${expected}`);
  const streams = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", out.video], { encoding: "utf8" }).stdout;
  assert.match(streams, /video[\s\S]*audio[\s\S]*subtitle/);
  const srt = await readFile(out.srt, "utf8");
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:0\d,\d{3}\nToday: lighthouses, wind and stars\.\n/);

  // Everything again: nothing new is paid for.
  const calls = fake.requests.length;
  await ep.transcribeEpisode(e, { chunkSeconds: 60 });
  await ep.makeStills(e);
  await ep.makeCutaways(e, { moments: [1, 2] });
  await ep.makeIntro(e);
  const paidPaths = new Set(["/api/v1/chat/completions", "/api/v1/audio/transcriptions", "/api/v1/audio/speech", "/api/v1/videos"]);
  assert.equal(fake.requests.slice(calls).filter((r) => r.method === "POST" && paidPaths.has(r.path)).length, 0);

  await ep.makeCutaways(e);
  assert.ok(await ep.cutawayPath(e, m, 3));
  const lines = await ep.status(e);
  assert.match(lines.at(-1)!, /spent so far: \$\d/);
  const total = (await ledgerTotals(e.store.ledger)).usd!;
  // 3 transcripts, moments + intro chat, 3 stills, 3 clips (5 s, fake reports 0.015), 1 voice line
  assert.equal(total, Math.round((3 * 0.0001 + 2 * 0.002 + 3 * 0.139 + 3 * 0.015 + 0.0012) * 1e6) / 1e6);
});

test("a chunk with no timestamps is transcribed again in 60 s pieces", async () => {
  const noTimes = await startFake({ transcribe: () => ({ text: "words without times", usage: { cost: 0.0001 } }) });
  useFake(noTimes);
  try {
    const e = await ep.newEpisode(audio, { name: "notimes", log: quiet });
    const t = await ep.transcribeEpisode(e, { chunkSeconds: 120 });
    assert.equal(noTimes.calls("/api/v1/audio/transcriptions"), 4, "one 120 s chunk, its two 60 s pieces, and the 10 s tail");
    assert.deepEqual(t.segments.map((s) => [s.start, Math.round(s.end)]), [[0, 60], [60, 120], [120, 130]]);
  } finally {
    await noTimes.close();
    useFake(fake);
  }
});

test("CLI: --dry-run prints the estimate and spends nothing", () => {
  const before = fake.requests.length;
  const res = spawnSync(process.execPath, ["--import", "tsx", "src/app/cli.ts", "cutaways", "e2e", "--dry-run"], { encoding: "utf8", env: process.env });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Cutaways: 3 mischief clips, 5 s at 480p, about \$0\.075/);
  assert.equal(fake.requests.length, before);
  assert.ok(probeDuration(audio) > 129);
});

test("CLI: .env is loaded before the config is read", async () => {
  const { mkdtemp: mk, writeFile: wf } = await import("node:fs/promises");
  const cwd = await mk(join(tmpdir(), "env-check-"));
  await wf(join(cwd, ".env"), `MISCHIEF_VOICE=sarah\nMISCHIEF_RUNS_DIR=${runs}\n`);
  const env = { ...process.env };
  delete env.MISCHIEF_VOICE;
  delete env.MISCHIEF_RUNS_DIR;
  const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "esm", "index.mjs");
  const res = spawnSync(process.execPath, ["--import", tsx, join(process.cwd(), "src/app/cli.ts"), "intro", "e2e", "--dry-run"], { encoding: "utf8", env, cwd });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\(sarah\)/);
});

test("an episode name already used for other audio is refused, the same audio reopens it", async () => {
  const other = join(runs, "other-episode.mp3");
  spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "5", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k", other]);
  const first = await ep.newEpisode(audio, { name: "reuse", log: quiet });
  assert.equal((await ep.newEpisode(audio, { name: "reuse", log: quiet })).audio, first.audio);
  await assert.rejects(ep.newEpisode(other, { name: "reuse", log: quiet }), /already exists with different audio\. Pick a new --name/);
});

test("CLI: a failed clip makes the command exit 1, with no next step", async () => {
  const { spawn } = await import("node:child_process");
  fake.failNext("/api/v1/videos", 401);
  const child = spawn(process.execPath, ["--import", "tsx", "src/app/cli.ts", "cutaways", "e2e", "--moment", "1", "--duration", "3"], { env: process.env });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const code = await new Promise<number | null>((r) => child.on("close", r));
  assert.equal(code, 1, out);
  assert.match(out, /1 of 1 cutaways not made \(see above\)/);
  assert.doesNotMatch(out, /Next:/);
});
