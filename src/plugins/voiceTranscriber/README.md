# VoiceTranscriber

Transcribe Discord voice messages and audio and video attachments in place, using
[Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/) with the
`@cf/openai/whisper-large-v3-turbo` ("Whisper Large") model.

There are three ways to start a transcription:

- The **Transcribe** button rendered under the clip, right below the voice message or audio attachment.
- The **Transcribe** button in the message hover toolbar.
- The message context menu.

The transcript is then shown inline under the clip, with **Copy**, **Insert** and **Dismiss**
actions. Transcripts are cached per message for the session, so they survive scrolling and
re-rendering, and no modal is needed.

Video attachments work too. The client demuxes the clip, keeps only its audio track and posts that
to the Worker as a small WAV, so nothing has to be re-encoded server side. That limits a clip to the
Worker's `MAX_AUDIO_BYTES` (24 MiB by default, roughly 13 minutes of audio). The plugin reads that
value from the Worker's `GET /` response, so raising `MAX_AUDIO_BYTES` and redeploying is enough to
transcribe longer videos; there is nothing to keep in sync by hand.

The transcription itself runs in a small, standalone Cloudflare Worker that lives in
[`whisper-worker/`](../../../whisper-worker) at the root of this repository. It does not use
any of the Vencord services in this repo.

## Setup

1. Deploy the Worker. See [`whisper-worker/README.md`](../../../whisper-worker/README.md).
2. Open the plugin settings and fill in:
   - **Worker URL** – the `https://<name>.<subdomain>.workers.dev` URL printed by `wrangler deploy`.
   - **Api Key** – the same value you stored as the Worker's `AUTH_TOKEN` secret (only if you set one).
   - **Task** – `Transcribe` to keep the spoken language, or `Translate to English`.
   - **Language** – optional language hint such as `en` or `de`.
   - **Auto transcribe** – transcribe every voice message and audio attachment as soon as it
     appears, without clicking. Off by default because it spends Cloudflare quota automatically.
   - **Show on regular audio attachments** – also offer the action for non-voice-message audio files.
   - **Show on video attachments** – also offer the action for video files.

## Notes

- The audio is not uploaded by the client. The plugin sends the attachment URL to the Worker, which
  downloads it from Discord's CDN and forwards it to Workers AI. This keeps the request small and
  avoids re-uploading audio the client already has a URL for.
- Videos are the exception: the Worker cannot demux a container, so the client decodes the audio
  track itself and posts the WAV to the Worker's raw bytes route. Chromium already demuxes every
  container Discord serves and the decode resamples to Whisper's 16 kHz, so no ffmpeg.wasm (and no
  extra dependency) is involved. The WAV is 32 KB per second, so a long video hits the Worker's
  `MAX_AUDIO_BYTES` limit, which the plugin asks the Worker for before uploading.
- The Worker only downloads from Discord CDN hosts by default. Change `ALLOWED_HOSTS` if you want to
  transcribe audio hosted elsewhere.
- On Discord Desktop the renderer needs the Worker host in its CSP. `native.ts` already allows
  `*.workers.dev`; a Worker on a custom domain must be added under
  **Settings → Vencord → Custom CSP Rules** as well. The browser extension needs no CSP setup.
- Transcription quality and cost are entirely up to your Cloudflare account. Workers AI has a daily
  free allocation, after which Whisper is billed per audio minute.
