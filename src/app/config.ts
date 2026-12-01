/**
 * config.ts: default models. Each can be changed with an environment variable (in
 * .env) without touching code. Check today's ids with `npm run models` first.
 *
 * Tested by the kit authors: the image model and mischief (see AGENTS.md). The chat,
 * transcription and speech defaults are listed by OpenRouter but marked untested in
 * AGENTS.md until a real run confirms them.
 */

export const config = {
  chatModel: process.env.MISCHIEF_CHAT_MODEL ?? "google/gemini-3.8-flash",
  imageModel: process.env.MISCHIEF_IMAGE_MODEL ?? "google/gemini-3-pro-image",
  transcribeModel: process.env.MISCHIEF_TRANSCRIBE_MODEL ?? "openai/whisper-large-v3",
  speechModel: process.env.MISCHIEF_SPEECH_MODEL ?? "elevenlabs/eleven-v4-turbo",
  /** Voice ids are per model: GET /api/v1/audio/speech/models/<author>/<slug>. */
  voice: process.env.MISCHIEF_VOICE ?? "george",
  /** The look of every cutaway still. Override per episode with --style. */
  style:
    process.env.MISCHIEF_STYLE ??
    "Flat graphic editorial illustration printed as a two-colour risograph: bold simple shapes, flat fills, visible halftone grain and slight misregistration, warm off-white paper, a limited palette of fluorescent pink, teal and deep navy",
  title: "mischief-podcast-to-video",
};
