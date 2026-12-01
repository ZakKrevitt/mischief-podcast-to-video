# mischief-podcast-to-video

An audio episode in, a 16:9 video out. A transcription model finds what was said and when, a chat model picks the key moments, an image model illustrates each idea, [tbc/mischief-1](https://openrouter.ai/tbc/mischief-1) turns each illustration into a moving cutaway, a speech model voices a short intro, and ffmpeg lays it all over the full episode with captions. All on one OpenRouter key, about $1.35 for a 30 minute episode.

The cutaways illustrate ideas, never the people talking. The default look is a two-colour risograph editorial illustration; change it per episode with `--style`.

The sample is a made-up 80 second episode about how honeybees find their way home (`samples/episode.txt`, voiced by `npm run make-sample`). 

![Moment 1 cutaway](media/sample-moment1.gif)

Real run: the sample voiced for about $0.001 (the speech API reported no cost; per-character estimate), moment 1's still for $0.138 in 15.6 s, and a 3 s 480p cutaway for $0.015 in 13.9 s.

## Copy for AI

```text
Build a "podcast to video" tool in this project on OpenRouter: the user gives an audio episode
(theirs, or one they have rights to) and gets a 16:9 video with illustrated cutaways on the key
moments, captions, and a short voiced intro.
Use https://github.com/ZakKrevitt/mischief-podcast-to-video as the reference implementation:
src/mischief.ts (copy it in as-is), src/lib/ (the paid calls, cache, clips, ffmpeg and captions),
src/app/moments.ts and src/app/episode.ts (the steps), and AGENTS.md (model facts and rules).
Steps, each a separate command:
1. Transcribe with a transcription model: POST /api/v1/audio/transcriptions, base64 input_audio,
   response_format verbose_json, timestamp_granularities ["segment","word"]. Split long audio into
   chunks with ffmpeg (uploads cap at 25 MB, providers time out after 60 s of work) and offset
   each chunk's timestamps. If a chunk returns no timestamps, transcribe it again in 60 s pieces
   and use each piece's offset as its time.
2. A chat model reads the timestamped transcript and picks 6 to 10 key moments (start, end, a
   one-line summary, an image prompt that illustrates the idea and never the speakers, and a
   motion prompt). Save them as a file the user can edit.
3. One 16:9 still per moment with an image model, with one style line in front of every prompt,
   then a 5 s 480p mischief cutaway from each still.
4. A 10 s intro script from the chat model, voiced with a text-to-speech model
   (POST /api/v1/audio/speech returns raw audio bytes; read the cost from /api/v1/generation).
5. ffmpeg: the intro over a title card, then the full episode audio with each cutaway at its
   moment (looped forward and back, at most 15 s, then the card), and captions from the word
   timestamps as a subtitle track or burned in.
Check current model ids and prices first (GET /api/v1/models?output_modalities=transcription,
=image, GET /api/v1/audio/speech/models, GET /api/v1/videos/models); do not trust ids from memory.
mischief limits: image to video only, a start image AND a prompt every time, 16:9 only, 3 or 5 s,
480p (832x480) or 720p, 16 fps, no audio, seed not repeatable. Async API: POST /api/v1/videos,
poll polling_url until completed, download /api/v1/videos/{id}/content?index=0 within 24 hours.
Read the key from OPENROUTER_API_KEY in .env and never hardcode it. Run at most 3 video jobs at
once and stop a batch when createBatchGuard in src/mischief.ts says so. Save each job id as soon as
it is submitted, and cache every paid output by a hash of its inputs so a rerun never pays twice.
Show the cost and wall time of every call and the total. Never retry a paid call automatically.
Do not generate images of the real hosts or guests.
```

## Quickstart

Needs Node 20.12 or newer and ffmpeg.

```bash
git clone https://github.com/ZakKrevitt/mischief-podcast-to-video && cd mischief-podcast-to-video
npm install
cp .env.example .env          # then paste your key from openrouter.ai/settings/keys
npm test                      # offline, no key used, about 15 s
```

The smallest real run, one still and one 3 s cutaway for the sample's first moment, about $0.155:

```bash
npm run make-sample           # optional: samples/episode.mp3 is committed; this re-voices samples/episode.txt, about $0.001
npm run test-run              # writes media/sample-moment1.jpg, .mp4 and .gif
```

A whole episode:

```bash
npm run transcribe -- my-episode.mp3 --name ep12   # about $0.014 for 30 minutes
npm run moments -- ep12                            # under $0.01; then edit runs/ep12/moments.json
npm run stills -- ep12                             # 8 stills, about $1.12
npm run stills -- ep12 --moment 3 --again          # don't like one? about $0.14
npm run cutaways -- ep12                           # 8 cutaways at 5 s 480p, $0.20
npm run intro -- ep12                              # writes intro.json and voices it, a few cents
npm run assemble -- ep12 --art cover.jpg           # runs/ep12/episode.mp4 and .srt, free
```

## Commands

| Command | What it does | Costs |
| --- | --- | --- |
| `npm run transcribe -- <audio>` | Starts an episode (named after the file, or `--name`) and transcribes it in chunks (`--chunk 600` seconds) | about $0.00045 a minute with whisper-large-v3 |
| `npm run moments -- <name>` | Picks the key moments into `moments.json`. `--count 8`, `--style "..."`, or `--from my-moments.json` to skip the chat call | under $0.01 |
| `npm run stills -- <name>` | One 16:9 still per moment. `--moment 3`, `--again` with `--moment` for a new version | about $0.14 a still |
| `npm run cutaways -- <name>` | One mischief clip per moment. `--duration 5` or `3`, `--resolution 480p` or `720p`, `--moment`, `--retry-failed` | $0.025 per 5 s clip at 480p |
| `npm run intro -- <name>` | Writes `intro.json` (about 10 s, `--seconds`) and voices it. Edit the file and run again to re-voice | a few cents |
| `npm run assemble -- <name>` | `episode.mp4` and `episode.srt`. `--art cover.jpg` for the title card, `--max-cutaway 15`, `--burn`, `--gif` | free |
| `npm run status -- <name>` | What each moment has, and the spend so far | free |
| `npm run projects` | Every episode in `runs/` with its spend | free |
| `npm run models` | Today's model ids and prices from OpenRouter | free, no key |

Every paid command prints its estimate first; add `--dry-run` to stop there. Then it prints each call's real cost and wall time, and the run and episode totals. Nothing is paid twice: a step run again reuses what it made, and a cutaway that was cut off mid-run resumes its saved job.

## What to expect

- A cutaway is 5 s. It plays forward and back for up to 15 s at its moment, then the title card takes over, so a long moment does not sit on one loop.
- Speech does not report its cost. The speech endpoint returns raw audio with no cost in it, and in our runs the generation lookup returned none either, so voice lines are logged at the per-character estimate (marked "(estimate)"). Check https://openrouter.ai/activity for the real figure.
- Transcription with openai/whisper-large-v3 and speech with hexgrad/kokoro-82m were confirmed by a real run (see AGENTS.md); the default intro voice, elevenlabs/eleven-v4-turbo, is listed but untested. If a model fails, set `MISCHIEF_TRANSCRIBE_MODEL`, `MISCHIEF_SPEECH_MODEL` or `MISCHIEF_VOICE` in `.env`.
- If a transcription model returns no timestamps, the kit transcribes in 60 s pieces and captions are placed to within a minute.
- Use only episodes you own or have rights to, and do not generate images of the real hosts or guests.

## Layout

```text
src/mischief.ts         the mischief client, copied unchanged from mischief-template
src/lib/                the paid calls, cache and ledger, clips, ffmpeg, captions (shared by the Tier C kits)
src/app/moments.ts      chunks, merging, the moments prompt and checks, the picture layout
src/app/episode.ts      the steps
src/app/cli.ts          the npm run commands
scripts/make-sample.ts  voices the sample script
scripts/test-run.ts     one still and one cutaway from the sample
scripts/models.ts       today's model ids and prices
samples/                the sample script and its hand-written moments
test/                   offline tests against a fake OpenRouter
AGENTS.md               model facts and rules for coding agents
```

## Keys

The key lives only in `.env`, which git ignores. `npm install` turns on a pre-push hook that refuses to push anything that looks like a key, in the files or in history. Run it by hand with `npm run check-keys`.

## License

MIT
