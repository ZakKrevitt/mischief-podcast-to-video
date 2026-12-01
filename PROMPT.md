# Copy for AI

Paste this into your coding agent.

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
