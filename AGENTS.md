# AGENTS.md

Notes for coding agents working in this repo or copying it into another project.

## What this repo is

An audio episode in, a 16:9 video out. A transcription model gives timestamps, a chat model picks the key moments, an image model illustrates each idea (never the speakers), `tbc/mischief-1` animates each illustration into a cutaway, a speech model voices a short intro, and ffmpeg lays it all over the full episode audio with captions. Every step is its own command.

- `src/app/moments.ts`: the pure parts, no I/O: `chunkPlan` and `mergeTranscripts` (transcription chunks and their time offsets), `transcriptLines`, the moments prompt and `validateMoments`, `stillPrompt`, the intro prompt, and `layout` (where cutaways and the title card go).
- `src/app/episode.ts`: the steps (`transcribeEpisode`, `pickMoments`, `makeStills`, `makeCutaways`, `makeIntro`, `assemble`) and `status`.
- `src/app/config.ts`: default models and the default look, each overridable from `.env`.
- `src/app/cli.ts`: the `npm run` commands. `scripts/make-sample.ts` voices the made-up sample episode; `scripts/test-run.ts` makes one still and one cutaway from it.

## How an episode is stored

```text
runs/<name>/episode.mp3      a copy of your audio
runs/<name>/transcript.json  merged transcript: text, segments and words with episode-time stamps
runs/<name>/moments.json     the key moments: start, end, summary, image, motion, plus title and style. Edit freely
runs/<name>/intro.json       the intro script. Edit it and run intro again to re-voice it
runs/<name>/state.json       still variants and the episode art
runs/<name>/cache/           every paid output by the hash of its inputs
runs/<name>/costs.jsonl      one line per paid call
runs/<name>/episode.mp4, .srt
```

## Transcription

The episode is cut into 10 minute chunks (`--chunk` seconds), each re-encoded as 16 kHz mono 48 kbps MP3 (about 3.6 MB, under the 25 MB upload cap) and sent as base64 `input_audio` with `verbose_json` and segment and word timestamps. Each chunk's stamps are moved by the chunk's start. A chunk that comes back with text but no timestamps is transcribed again in 60 s pieces, and each piece becomes one segment spanning its minute: captions are then right to within a minute, which is the recipe's fallback. Chunks are cached by the audio's hash and their start and length, so a rerun is free.

## Moments and the picture

The chat model sees the transcript as `[m:ss = Ns to Ns] text` lines and returns 6 to 10 moments (default 8, `--count`). `validateMoments` clamps them to the episode, sorts them, and trims overlaps. Each moment's image prompt gets the style line in front and "no text, no real people" behind: the brief is to illustrate ideas, never the hosts or guests.

`layout` places each cutaway at its moment's start for at most 15 s (`--max-cutaway`), played forward and back (ping-pong) so a 5 s clip fills it without a jump, and the title card everywhere else. A two-minute moment does not sit on one loop for two minutes. The title card is your episode art (`--art`) or, by default, the first still blurred and darkened. A moment with no cutaway yet shows the card, so a partial run still assembles.

The voiced intro plays over the card with a slow push-in, then the full episode audio follows unchanged. Captions come from the transcript's word timestamps (grouped into short cues), else its segments, else the text spread over the length; the intro's captions come from its own text. They are a soft subtitle track plus `episode.srt`; `--burn` burns them in when ffmpeg has libass.

## What it costs

| Step | For a 30 minute episode | Cost |
| --- | --- | --- |
| Transcription | 1,800 s with `openai/whisper-large-v3` | about $0.014 |
| Moments and intro | 2 chat calls | under $0.02 |
| Stills | 8 | about $1.12 |
| Cutaways | 8 at 5 s 480p | $0.20 |
| Intro voice | about 150 characters | under $0.01 |

About $1.35 in all. Every command prints its estimate first, then each call's real cost and wall time, then the run and episode totals.

## Model facts

Checked against OpenRouter on 2026-12-01. "Tested" means a paid run from one of the mischief kits confirmed it; "listed" means OpenRouter's model API and docs show it but no kit has run it yet. Run `npm run models` (free, no key) for today's ids and prices before changing a default.

| Step | Default model | Endpoint | Price | Status |
| --- | --- | --- | --- | --- |
| Plan (chat, JSON) | `google/gemini-3.8-flash` | `POST /api/v1/chat/completions`, `response_format: {type: "json_object"}` | $0.000000825 in, $0.000004125 out per token; a plan is well under $0.01 | listed |
| Stills | `google/gemini-3-pro-image` | `POST /api/v1/chat/completions`, `modalities: ["image","text"]`, `image_config: {aspect_ratio: "16:9"}` | about $0.14 a still | tested (atlas, swarm, beat-cutter, recipes) |
| Motion | `tbc/mischief-1` | `POST /api/v1/videos` (async) | $0.005/s at 480p, $0.01/s at 720p | tested (every kit) |
| Speech | `elevenlabs/eleven-v4-turbo`, voice `george` | `POST /api/v1/audio/speech` | $0.00004 per character | listed, untested |
| Transcription | `openai/whisper-large-v3` | `POST /api/v1/audio/transcriptions` | $0.0000075 per second of audio | listed, untested |

Every default can be changed in `.env` (see `src/app/config.ts`) without touching code.

### Speech (untested by us)

Confirmed 2026-12-01: hexgrad/kokoro-82m with voices af_heart and bm_george returned MP3 (10 lines, 1,069 characters, 73.6 s of audio). No cost came back for any of the 10 calls (cost null); the per-character estimate was $0.0011.

From OpenRouter's text-to-speech guide: `POST /api/v1/audio/speech` with `{model, input, voice, response_format}` is OpenAI compatible and returns raw audio bytes, not JSON. `response_format` is `mp3`, `pcm` or `wav` and defaults to `pcm`; `wav` works only on Gemini TTS, and Gemini and HeyGen refuse `mp3`. The response has no cost in it, only an `X-Generation-Id` header: the client reads `total_cost` from `GET /api/v1/generation?id=...` (free) and falls back to the per-character estimate. Voice ids are per model: `GET /api/v1/audio/speech/models/<author>/<slug>`. `elevenlabs/eleven-v4-turbo` lists `george`, `sarah`, `adam` and 18 more, mp3 or pcm. Cheaper listed options: `hexgrad/kokoro-82m` (about $0.000001 per character, voices like `af_heart`, `bm_george`), `deepgram/aura-2`. The client sniffs the bytes, so a provider that sends PCM when asked for MP3 still works (wrapped as 24 kHz mono WAV).

### Transcription (untested by us)

Confirmed 2026-12-01: openai/whisper-large-v3 on the 73.6 s sample returned 22 segments and 201 words, every word with start and end times, for $0.00055 (usage.cost reported) in 2.8 s.

From OpenRouter's speech-to-text guide: `POST /api/v1/audio/transcriptions` with a JSON body `{model, input_audio: {data: <base64, no data: prefix>, format: "mp3"}, response_format: "verbose_json", timestamp_granularities: ["segment","word"]}`. The response has `text`, `segments` (start, end, text), `words` (word, start, end) and `usage.cost`. Which fields come back varies by provider; models that cannot do `verbose_json` return a free 400 (`openai/gpt-4o-transcribe` is one). Uploads are capped at 25 MB on most providers, and providers time out after 60 s of processing per request, so long audio is split into chunks with ffmpeg and the timestamps are offset by each chunk's start. When a model returns no timestamps, the kit times things from the audio file lengths instead.

### Images

`google/gemini-3-pro-image` through chat completions returns the image as a `data:image/png;base64,...` URL in `choices[0].message.images[0].image_url.url`. 4K needs `google/gemini-3-pro-image-preview` with `image_config.image_size: "4K"`; the non-preview id refuses 4K with a free 400. `usage.cost` is reported.


### mischief

| Fact | Value |
| --- | --- |
| Model id | `tbc/mischief-1` (provider Ambient) |
| Input | One `first_frame` image AND a text prompt. Both are required (400 without a prompt). No `last_frame` |
| Output | 16:9 only: 480p is 832x480, 720p is 1280x720. Other image shapes are center-cropped. 16 fps, H.264, no audio |
| Duration | 3 or 5 s (3.06 s or 5.06 s of video) |
| Seed | Accepted but not repeatable: keep the MP4, not the seed |
| Price | $0.005 per second at 480p, $0.01 at 720p. `usage.cost` on the completed job matches |
| Wall time | 16 to 27 s per clip |
| Lifetime | Downloads expire after 24 hours |

The API is async: `POST /api/v1/videos` returns `{id, polling_url}`; poll `polling_url` until `status` is `completed` (or `failed`, `cancelled`, `expired`); download `/api/v1/videos/{id}/content?index=0`.

## Rules for code that calls OpenRouter here

- Every POST is a paid generation. Never retry one automatically. Polls, downloads and the free `/generation` cost lookup are the only things retried.
- Cache every paid output by a hash of its exact inputs (`Store` in `src/lib/store.ts`), so running a step again never pays twice. To make a new version on purpose, change an input (the kits use a `variant` number); the old file stays.
- Save a video job's id as soon as `submit()` returns, before polling (`src/lib/clips.ts` does). After a poll or download error, the clip stays `submitted` and the next run resumes the job for free with `poll()` and `download()`. Only a clip with no job, or one that ended `failed`, `cancelled` or `expired`, is submitted again.
- A video submit (mischief or Seedance) that failed and may have been billed (a 5xx or a network error) is not submitted again on the next run unless the user passes `--retry-failed`, because the first job may be running: check https://openrouter.ai/activity first.
- Run video jobs 3 at a time (`mapWithConcurrency`) and stop a batch when `createBatchGuard()` says so: a bad key (401), no credits (402), no access (403), 3 submits in a row failing with a 5xx, a network error or a 429, or 5 may-be-billed failures in one batch.
- Errors from every call are `MischiefError`s with a phase, so `billingOutcome(err)` works on all of them: a 4xx, or an error before the request, is `not_billed`; a 5xx, a network error, or a 200 whose body was unusable is `may_be_billed`.
- Show the cost and wall time of every call, and the run and project totals (`costs.jsonl` per project). Use `usage.cost` when OpenRouter reports it, the price table in `src/lib/prices.ts` otherwise. An unknown cost makes a total unknown, never $0.
- Read the key from `OPENROUTER_API_KEY` in `.env`. Never hardcode it, never log it. The mischief client sends it only to openrouter.ai and its subdomains, never to signed storage URLs.
- mischief is image to video only: every clip needs a start image and a prompt. Do not promise a repeatable clip from a seed.
- Use only images, audio and words you own or have rights to. Do not generate likenesses of real people.

## Tests

`npm test` runs everything offline in about 10 s: `test/fake-openrouter.ts` is a local server that answers every endpoint with real media made by ffmpeg, so the tests drive the real pipeline, cache, resume, batch guard and ffmpeg assembly with no key and no spend. `npm run typecheck` too, before pushing. ffmpeg must be installed.

## Layout of the shared code

`src/mischief.ts` is copied unchanged from [mischief-template](https://github.com/ZakKrevitt/mischief-template); change it there and copy it out. `src/lib/` is the same in the Tier C kits (short-film, podcast-to-video, lesson-builder):

```text
src/lib/openrouter.ts   chatJson, image, speech, transcribe, music: one paid call each, with cost and wall time
src/lib/clips.ts        makeClips: mischief takes with saved job ids, resume, batch guard, 3 at a time
src/lib/store.ts        the hash cache for paid outputs and the costs.jsonl ledger
src/lib/ffmpeg.ts       fit a clip to a length (hold, loop, ping-pong), stills as video, joins, music ducking, mux
src/lib/captions.ts     SRT from word or segment timestamps, or from known text spread over a known length
src/lib/audio.ts        SSE audio chunks, magic-byte sniffing, PCM to WAV
src/lib/prices.ts       the price table for estimates
src/lib/project.ts      runs/<name>/ folders and project names
src/app/moments.ts      chunks, merging, moments, layout (pure)
src/app/episode.ts      the steps
```

## Extending

- Another transcription model: set `MISCHIEF_TRANSCRIBE_MODEL` and add its per-second price to `src/lib/prices.ts`. If it cannot do `verbose_json`, it returns a free 400; pick one that can (whisper, scribe, nova and others list it).
- Diarization (who spoke when) is a `diarize: true` flag on providers that support it; it is not used here because cutaways illustrate ideas, not speakers.
- Keep paid actions in the CLI.

## Sample

`samples/episode.txt` is a made-up two-host script (no real show or people). `npm run make-sample` voices it with `hexgrad/kokoro-82m` (voices `af_heart` and `bm_george`, about $0.001) into `samples/episode.mp3`. `samples/moments.json` is a hand-written moments file for it, so `npm run test-run` needs no transcription or chat call.
