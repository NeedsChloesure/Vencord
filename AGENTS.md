# Agent Development Guide

This is Chloe's personal fork of [Vencord](https://github.com/Vendicated/Vencord) (upstream 1.15.13).
Everything described under [Local modifications](#local-modifications) lives on the `my-additions`
branch and is not intended for upstream.

## Working in this repo

- **Package manager is pnpm** (`pnpm@12.15.0`, see `packageManager` in `package.json`). Don't
  `bun install` — it would rewrite `pnpm-lock.yaml`.
- **Checks:** `pnpm test` runs `buildStandalone`, `testTsc`, `lint`, `lint-styles` and
  `generatePluginJson`. During development the individual pieces are faster:
  `npx tsc --noEmit`, `npx eslint <paths>`, `npx stylelint "src/plugins/<name>/*.css"`.
  If pnpm is not installed, the build can be run directly with
  `node --require=./scripts/suppressExperimentalWarnings.js scripts/build/build.mjs --standalone`.
  `pnpm test:ts` typechecks only; `pnpm lint` lints only.
- **Plugins are auto-discovered** from `src/plugins/<name>/`. There is no registry to update; a
  directory with an `index.tsx` whose default export is `definePlugin({...})` is enough. The same
  goes for `src/userplugins/` (gitignored).
- **Every source file needs the GPL header** exactly as in `scripts/header-new.txt`. Extra lines
  *inside* that comment block fail `simple-header/header`; put attribution in a separate comment
  below it.
- **Style:** 4 spaces, double quotes, semicolons, sorted imports (`simple-import-sort`), no unused
  imports, and `path-alias/no-relative` — import across directories through `@utils`, `@api`,
  `@components`, `@webpack` aliases, not `../..`.
- **Never commit** `dist/` or `src/userplugins`.
- Plugins should not add third-party dependencies; use what `package.json` already has.

## Local modifications

### Purgecord (new plugin)

`src/plugins/purgecord/` is a port of [Purgecord](https://github.com/feelmypain/purgecord), a
userscript fork of [Undiscord](https://github.com/victornpb/undiscord), into a Vencord plugin. It
bulk deletes your own messages in a channel, DM, or whole server by walking Discord's search (or
channel history for DMs) and issuing individual deletes.

Layout:

| File | Role |
| --- | --- |
| `index.tsx` | Plugin definition, trash-can button in the channel header, settings page text. |
| `core.ts` | The ported engine: search/history pagination, filters, rate limiting, thread reopening, sweeps. |
| `plan.ts` | Turns the Server ID / Channel ID fields into a queue of jobs. |
| `engine.ts` | Singleton engine instance, wires it to the panel store, validates and starts runs. |
| `store.ts` | Panel state (form draft, log lines, run status) held outside React. |
| `Panel.tsx` | The modal: form on the left, live log on the right, plus `openPanel()`. |
| `confirm.tsx` | Destructive `ConfirmModal` shown before the first page is deleted. |
| `picker.ts` | Click-a-message picker for the message range fields. |
| `discord.ts` | Token, current user, current guild/channel and guild list lookups. |
| `settings.ts` | The two pacing settings. |

Things worth knowing before touching it:

- **`core.ts` is the original engine with minimal changes.** Read the comments before "simplifying"
  the pagination, the retry classification or the backoff maths — each one encodes a real Discord
  API behaviour. `core.ts` and `plan.ts` carry the MIT attribution for Undiscord/Purgecord; keep it.
- **The token comes from `AuthenticationStore`**, not from a settings field. There is deliberately
  no token input.
- **Deletes go through raw `fetch`, not `RestAPI`**, because the engine needs response headers
  (`x-ratelimit-*`, `retry-after`) and exact status codes. On success it dispatches
  `MESSAGE_DELETE` so the local message cache drops the message; without that the chat keeps
  rendering messages that no longer exist.
- **The form draft and log live in `store.ts`, not in React state**, so closing the modal mid-run
  loses nothing and reopening shows the run in progress. Subscribers re-render through
  `usePanelStore()`.
- **A whole-server run with no author and no filter is refused** in `engine.ts`; an empty form must
  not be able to start a server-wide delete. Any channel target, author or filter lifts the guard.
- The delays are plugin settings (`settings.ts`), so pacing preferences persist; the panel sliders
  write straight into them.

### VoiceTranscriber (new plugin) and `whisper-worker/`

`src/plugins/voiceTranscriber/` transcribes voice messages and audio and video attachments in place
using Cloudflare Workers AI (`@cf/openai/whisper-large-v3-turbo`). The transcription runs in
`whisper-worker/`, a standalone Cloudflare Worker at the repository root that has no dependency on
Vencord or this build system. The plugin talks to it over `fetch` with a configurable URL and
optional bearer token.

- Audio is transcribed by URL: the plugin sends the attachment URL and the Worker downloads it.
  Video cannot work that way, because the Worker has no container demuxer, so the **client**
  decodes the video's audio track (`OfflineAudioContext.decodeAudioData`, which also resamples to
  Whisper's 16 kHz), wraps it in a WAV and posts it to the Worker's raw-bytes route. No ffmpeg.wasm
  and no new dependency. The WAV is 32 KB per second, so long videos are refused past the Worker's
  `MAX_AUDIO_BYTES` — which the client reads from the Worker's `GET /` payload, so the two limits
  cannot drift apart.

- The worker also exposes `POST /translate`, which proxies text translation through a Kagi session
  and backs the translate plugin's "Kagi — via your own Worker" provider.
- `src/plugins/voiceTranscriber/native.ts` handles the main-process side; the worker URL is user
  configured, so `*.workers.dev` is added to the CSP connect-src list there.
- `whisper-worker/.dev.vars` is gitignored; start from `.dev.vars.example`.
- Author credit for the plugin uses the fork-local `Devs.localAuthor` in `src/utils/constants.ts`
  (`id: 0n`, no badge) — keep it anonymous.

### Translate (modified)

Upstream's `translate` plugin was extended with:

- A **"Kagi Translate — via your own Worker" provider** (`utils.ts`, `settings.tsx`). Translation
  goes through `whisper-worker`'s `POST /translate`, so the Kagi session token stays server side.
  Configured with `kagiWorkerUrl` plus the optional `kagiWorkerToken` (the worker's `AUTH_TOKEN`).
- **Reply in `<language>`**: replying to a translated message drafts a reply that is automatically
  translated into that message's detected source language (`TranslationAccessory.tsx`, and the
  `CREATE_PENDING_REPLY` flux handler in `index.tsx`). `findTargetLanguage` in `utils.ts` maps the
  detected code onto what the current provider actually accepts (`EN` → `en-us`, `zh_cn` →
  `zh-CN`, ...), which is why `TranslationValue` carries `sourceLanguageCode` as well as the label.
- A **CSP rule for `*.workers.dev`** in `native.ts` so the renderer may fetch the worker at all. A
  worker on a custom domain still needs that host added under Vencord's Custom CSP Rules.

The DeepL and Kagi IPC helpers in `native.ts` are upstream's, not part of this fork. The provider's
server side lives in `whisper-worker/src/index.ts`, so changes there usually belong to both plugins.

### TextReact (new plugin)

`src/plugins/textReact/` reacts to a message with text: letters become regional indicator emojis,
digits become keycaps, symbols that exist as an emoji map to it (`+` → ➕, `-` → ➖, `$` → 💲),
spaces use a configurable spacer emoji, and punctuation maps to its emoji (`?!` → ⁉️, `!!` → ‼️, a
repeated `?` or `!` uses the grey variant). Reachable from the message context
menu, or by holding a modifier and clicking the hover toolbar's Add Reaction button (the click is
claimed in the capture phase so the emoji picker never opens).

### ScheduledMessages (new plugin)

`src/plugins/scheduledMessages/` is a view on top of Discord's own scheduled messages. Scheduling,
storage and delivery are Discord's (`/users/@me/scheduled-messages`): the server sends the message on
time even if the client is closed. Scheduling stays Discord's own (the attach menu's schedule entry
point); since Discord only lists schedules in its inbox, the plugin adds an inline "only you" row per
pending message with **Send now**, **Edit message**, **Change time** and **Cancel**.

| File | Role |
| --- | --- |
| `index.tsx` | Plugin definition, hover-bar buttons, text-edit modal and the always-visible time line. |
| `native.ts` | Discord's `scheduledMessageStore`, the minified REST module, and the native scheduling dialogs. |
| `store.ts` | Injects/removes the inline rows from the native store, plus the update/cancel/send-now wrappers. |
| `time.ts` | The "today at ..." / "in 2 hours" formatting for the row. |

Things worth knowing:

- **Scheduling, storage and delivery belong to Discord.** Create schedules through Discord's attach
  menu. **Change time** opens Discord's native edit-time dialog; **Edit message** opens the plugin's
  text-edit modal and saves through Discord's scheduled-message update action. The editor preserves
  silent messages by showing their `@silent` prefix.
- The actions module's exports are minified, so `native.ts` finds it with `mapMangledModuleLazy` and
  its log strings (`"Failed to update scheduled message"`, ...). The store is found by
  `getScheduledMessagesForInbox` and the edit-time dialog by `id:"custom-time"`. A failed store read
  is logged and does not remove existing rows as if there were no schedules.
- Pending rows are **local messages, not stored data**: `store.ts` deletes and recreates them
  whenever the native list, the selected channel or a sweep notices a change, so never rely on a
  row's message id surviving. The sweep only prunes rows whose send time has passed; the server is
  what actually sends.
- All four actions are registered in `start()` through the message popover API and removed in
  `stop()`. A toolbar policy filters out other plugins' buttons on these local rows and adds a marker
  used to hide Discord's More button. The plugin depends explicitly on `MessagePopoverAPI`.
- The scheduled time is a separate, always-visible accessory line below the message, not part of
  the hover bar.
- The rows only exist for the selected channel; `CHANNEL_SELECT` rebuilds them and
  `CONNECTION_OPEN` refetches the list, because Discord clears its store on reconnect.

### UserMessagesPronouns (modified)

Ported from the `r/feat/pronouns-caching` branch: pronoun lookups are cached in IndexedDB through
`@api/DataStore` (`pronounsCache.ts`) instead of being fetched again for every render, with a
**Clear cache** button and a `cacheExpiration` setting in `settings.tsx`.

## Upstream guide

Vencord's own guide applies on top of the above:

- Write clean, simple code:
  - Only add abstractions when they provide clear value. Don't future-proof prematurely
  - Only handle cases that are relevant. Don't over-engineer for hypothetical edge-cases
- Before adding common logic, search the codebase (especially the utils folder) for existing implementations that can be reused. If one exists but isn't exported, extract it into a util.
- Don't add comments unless they provide valuable context or explanation that isn't immediately clear. Use single line style comments.
- Only add jsdoc to common API, never to private functions. Always add in api & utils, never in plugins
- Always prefer functions or plain objects over classes
- Always build with `--dev`: `pnpm build --dev`

Deeper instructions:

- [Live Discord Sessions](.skills/discord-session.md) - Run chrome for live testing & reverse engineering
- [Authoring Plugins](.skills/authoring-plugins.md) - Write and manage plugins

## Contribution Guidelines

AI contributions require a human in the loop who reviews and understands all changes before they are submitted.

- Never create an issue or PR yourself. The user must always submit contributions themselves, with you only providing assistance or guidance.
- Commits must include an `Assisted-by: Model` trailer in the commit message that states the specific model used. Never add `Co-authored-by:`.
