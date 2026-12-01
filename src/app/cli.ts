/**
 * The npm run commands. Each paid command prints its estimate first; add --dry-run
 * to see the estimate and stop. Every paid output is cached, so running a command
 * again only pays for what changed.
 */

import "./env.ts";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import type { Duration, Resolution } from "../mischief.ts";
import { ledgerTotals, money, seconds } from "../lib/store.ts";
import { readdir } from "node:fs/promises";
import { RUNS_DIR } from "../lib/project.ts";
import { estimateUsd } from "../lib/prices.ts";
import { config } from "./config.ts";
import {
  assemble, estimateCutaways, estimateTranscript, fmt, importMoments, loadMoments, makeCutaways, makeIntro, makeStills, momentNumbers, newEpisode,
  openEpisode, pickMoments, setArt, status, transcribeEpisode, type Episode,
} from "./episode.ts";


const [command, ...rest] = process.argv.slice(2);
const { values, positionals } = parseArgs({
  args: rest,
  allowPositionals: true,
  options: {
    name: { type: "string" },
    chunk: { type: "string" },
    count: { type: "string" },
    style: { type: "string" },
    from: { type: "string" },
    moment: { type: "string", multiple: true },
    again: { type: "boolean" },
    duration: { type: "string" },
    resolution: { type: "string" },
    seconds: { type: "string" },
    art: { type: "string" },
    burn: { type: "boolean" },
    gif: { type: "boolean" },
    "max-cutaway": { type: "string" },
    "retry-failed": { type: "boolean" },
    "dry-run": { type: "boolean" },
  },
});

const started = Date.now();
let opened: { ledger: string; before: number | null } | null = null;
const need = (what: string) => {
  const v = positionals.shift();
  if (!v) throw new Error(`Missing ${what}. See README.md for the commands.`);
  return v;
};
async function track(ep: Episode): Promise<Episode> {
  opened = { ledger: ep.store.ledger, before: (await ledgerTotals(ep.store.ledger)).usd };
  return ep;
}
const open = async () => track(await openEpisode(need("the episode name")));
const momentList = () => (values.moment ?? []).flatMap((s) => s.split(",")).map(Number);
async function runTotal(): Promise<string> {
  if (!opened) return "";
  const after = (await ledgerTotals(opened.ledger)).usd;
  const spent = after === null || opened.before === null ? null : Math.round((after - opened.before) * 1e6) / 1e6;
  return `this run ${money(spent)}, episode total ${money(after)}, `;
}

async function main() {
  switch (command) {
    case "transcribe": {
      const arg = need("an audio file or an episode name");
      const ep = await track(existsSync(arg) ? await newEpisode(arg, { name: values.name }) : await openEpisode(arg));
      console.log(`Transcribe: ${fmt(ep.duration)} of audio with ${config.transcribeModel}, about ${money(estimateTranscript(ep))}.`);
      if (values["dry-run"]) return;
      await transcribeEpisode(ep, { chunkSeconds: values.chunk ? Number(values.chunk) : undefined });
      console.log(`Next: npm run moments -- ${ep.name}`);
      return;
    }
    case "moments": {
      const ep = await open();
      if (values.from) {
        const m = await importMoments(ep, values.from);
        console.log(`moments.json: ${m.moments.length} moments from ${values.from}. Next: npm run stills -- ${ep.name}`);
        return;
      }
      console.log(`Moments: one ${config.chatModel} call, usually under $0.01.`);
      if (values["dry-run"]) return;
      await pickMoments(ep, { count: values.count ? Number(values.count) : undefined, style: values.style });
      return;
    }
    case "stills": {
      const ep = await open();
      const n = momentNumbers(await loadMoments(ep), momentList()).length;
      const perStill = estimateUsd(config.imageModel, { images: 1 });
      console.log(`Stills: ${n} with ${config.imageModel}, about ${money(perStill === null ? null : perStill * n)} before cached ones.`);
      if (values["dry-run"]) return;
      await makeStills(ep, { moments: momentList(), again: values.again });
      console.log(`Next: npm run cutaways -- ${ep.name}`);
      return;
    }
    case "cutaways": {
      const ep = await open();
      const duration = Number(values.duration ?? 5) as Duration;
      const resolution = (values.resolution ?? "480p") as Resolution;
      const n = momentNumbers(await loadMoments(ep), momentList()).length;
      console.log(`Cutaways: ${n} mischief clips, ${duration} s at ${resolution}, about ${money(estimateCutaways(n, duration, resolution))} before cached ones.`);
      if (values["dry-run"]) return;
      const results = await makeCutaways(ep, { moments: momentList(), duration, resolution, retryFailed: values["retry-failed"] });
      const unfinished = results.filter((r) => r.state !== "completed");
      if (unfinished.length) {
        console.log(`${unfinished.length} of ${results.length} cutaways not made (see above). Finished ones are kept; run npm run cutaways -- ${ep.name} again to finish the rest.`);
        process.exitCode = 1;
        return;
      }
      console.log(`Next: npm run intro -- ${ep.name}, then npm run assemble -- ${ep.name}`);
      return;
    }
    case "intro": {
      const ep = await open();
      console.log(`Intro: one ${config.chatModel} call (skipped if intro.json exists), then ${config.speechModel} (${config.voice}), a few cents.`);
      if (values["dry-run"]) return;
      const intro = await makeIntro(ep, { seconds: values.seconds ? Number(values.seconds) : undefined });
      console.log(`Intro, ${intro.seconds.toFixed(1)} s: "${intro.text}"\nEdit ${ep.dir}/intro.json and run this again to re-voice it.`);
      return;
    }
    case "assemble": {
      const ep = await open();
      if (values.art) await setArt(ep, values.art);
      await assemble(ep, { burn: values.burn, gif: values.gif, maxCutaway: values["max-cutaway"] ? Number(values["max-cutaway"]) : undefined });
      return;
    }
    case "status": {
      console.log((await status(await open())).join("\n"));
      return;
    }
    case "projects": {
      const dirs = existsSync(RUNS_DIR) ? (await readdir(RUNS_DIR, { withFileTypes: true })).filter((d) => d.isDirectory() && /^[a-z0-9]/.test(d.name)) : [];
      for (const { name } of dirs) {
        const ep = await openEpisode(name, () => {}).catch(() => null);
        if (!ep) continue;
        console.log(`${name}: ${fmt(ep.duration)}, ${money((await ledgerTotals(ep.store.ledger)).usd)} spent`);
      }
      return;
    }
    default:
      throw new Error(`Unknown command "${command ?? ""}". Commands: transcribe, moments, stills, cutaways, intro, assemble, status, projects.`);
  }
}

main()
  .then(async () => console.log(`(${await runTotal()}${seconds(Date.now() - started)})`))
  .catch(async (err) => {
    console.error(err instanceof Error ? err.message : err);
    if (opened) console.error(`(${await runTotal()}${seconds(Date.now() - started)})`);
    process.exitCode = 1;
  });
