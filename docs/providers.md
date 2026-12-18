# Provider integrations

The adapters live in `packages/provider-adapters`, and each one has a demo implementation. **Status:** each real adapter was written against the official documentation, verified on 2026-12-07. **None of the cloud adapters has been executed against the live service yet**, because no credentials were available during development. Piper TTS, which is local, was executed for real. Treat the first real run of each provider as a verification step: start with a private upload and a low budget.

## Gemini (text, structured output)

- SDK `@google/genai`: `ai.models.generateContent({ model, contents, config: { systemInstruction, temperature, maxOutputTokens, responseMimeType: 'application/json', responseSchema } })`.
- The schema is `videoContentJsonSchema` (a hand-written subset of JSON Schema). The response is validated with `videoContentSchema` (Zod) through `parseVideoContent`. Invalid output fails the node with a `validation` error, which is not retried.
- Token usage comes from `usageMetadata` and is turned into an estimated cost with the admin prices.
- The connection test (`models.get`) is a metadata call with no generation.
- The default model is `GEMINI_MODEL` (`gemini-3.5-flash-lite`). The node offers a model list.
- **Busy handling** (`classifyGeminiError`; verified against @google/genai 3.7.0 and the Gemini troubleshooting and rate-limit docs on 2026-12-16):
  - Transient errors:
    - 503 UNAVAILABLE ("high demand"), 500 and 502 → `provider`.
    - 504 and 408 → `timeout`.
    - Network failures → `network`.
    - A per-minute 429 → `rate_limit`, with RetryInfo `retryDelay` used as Retry-After.
  - A per-day 429 (QuotaFailure `…PerDay…`) is `quota`, and the node does not wait for it.
  - The SDK's own retries stay off (no `retryOptions`).
- **Model fallback:**
  - Each attempt tries the primary model, then each fallback model once.
  - Fallbacks must be in `GEMINI_FREE_TIER_MODELS`: models whose free-tier column on the official pricing page reads "Free of charge", verified 2026-12-16. They must also appear in `models.list` for the key; discovery is cached for 24 h per credential in `ProviderResponseCache`, provider `gemini-models`.
  - Paid-only models are rejected by the config schema.
  - Note: a project with billing enabled is billed for every model.
- **Waiting:**
  - If every model is unavailable, the runtime persists `retryAt`: about 30, 60, 120 and 240 s (`maxRetries`, ±20 % jitter, Retry-After wins), then every `deferMinutes` (15).
  - It gives up after `maxWaitMinutes` (60).
  - The schedule comes from `geminiRetrySchedule()`. `retryPolicyFor()` gives the runtime and `recover()` the matching attempt limit.
- **Discovery route:** `POST /api/integrations/gemini/models {credentialId, refresh}`. Without `refresh` it reads the cache only; `refresh` sends one free models.list request.

## Google video generation

- Model `gemini-omni-1.2-flash` through the Interactions API: `interactions.create({ model, input, background: true, response_format: { type: 'video', … } })`, then `interactions.get(id)` polling, and `interactions.cancel(id)` on cancellation.
- Limits used: 3–15 s per clip, 16:9 or 9:16, 720p or 1080p. Longer scenes are split into several clips.
- The operation id is stored in `ProviderOperation` **before** polling, so a restarted worker resumes the same paid operation instead of submitting a new one.
- Veo 3.1 preview models were retired on 2026-10-22, so the default does not use them.

## Pexels (stock footage)

- `GET https://api.pexels.com/videos/search` with the `Authorization` header set to the key. The best-matching HD file for each scene is downloaded and cached in storage.

## Pixabay (stock footage and photos)

Verified against https://pixabay.com/api/docs/ on 2026-12-08, using the 2026-12-02 snapshot. The live page refuses automated fetches with HTTP 429.

- **Search:** `GET https://pixabay.com/api/videos/` for videos and `GET https://pixabay.com/api/` for images. The key is the `key` query parameter (no header alternative), so request URLs are never logged.
  - Parameters used: `q` (≤ 100 characters), `lang=en`, `video_type`, `image_type=photo`, `orientation` (images only), `safesearch`, `order=popular`, `per_page=20`, `min_width`, `min_height`.
- **Selection:**
  - Videos: the smallest rendition that meets the target resolution is chosen; `medium` is usually 1920x1080. `large` is usually 4K, or empty when missing. If no rendition meets the target, the largest at ≥ 720p is used.
  - Footage must match the frame orientation (any orientation for 1:1).
  - Photos use `fullHDURL` with full API access, otherwise `largeImageURL` (≤ 1280 px).
  - Queries come from Gemini's scene `visualPrompt`, then a broader version, then the title.
- **Caching:** responses are stored for 24 hours in `ProviderResponseCache`, as Pixabay's rules require. Downloaded files are kept under `stock-cache/pixabay/` in storage.
- **Rate limit:** 100 requests per 60 s per key. A per-key limiter uses 90% of `X-RateLimit-Limit` and honours `X-RateLimit-Remaining`/`X-RateLimit-Reset`. HTTP 429 maps to `rate_limit`, which is retryable.
  - Runs are capped by `maxStockRequests` (default 40). When the cap is reached, footage already found is reused.
- **Automated use:** the docs say the API "is made for real human requests; do not send lots of automated queries", and that "Systematic mass downloads are not allowed".
  - Pixabay therefore runs only in MANUAL/RETRY executions. SCHEDULE/WEBHOOK executions fail with `permission` until an admin records Pixabay's permission (Settings → General).
- **Downloads:** only https URLs on `*.pixabay.com` are accepted. Redirects are followed manually and re-checked hop by hop.
  - The content type must be `video/*` or `image/jpeg|png|webp`. The size is capped while streaming, and each file is verified with FFprobe.
- **Errors:** plain-text bodies. HTTP 400/401/403 mentioning the key map to `auth`, other 400s to `validation`, and 5xx to `provider`. An expired or missing file (403/404/410) makes the app try the next candidate.
- **Licence and attribution:** Pixabay Content License. Every clip records "Video/Image by {user} on Pixabay" and the Pixabay page URL in its asset, logs and the video's `sources`.

## Wikimedia Commons (free stock footage and photos, no key)

- Adapter: `packages/provider-adapters/src/wikimedia.ts`. Handler: `wikimediaClips` in `apps/api/src/engine/handlers/video.ts`. Verified 2026-12-15 against API:Etiquette, the robot policy and the live API.
- **Endpoint:** `GET https://commons.wikimedia.org/w/api.php?action=query&format=json&formatversion=2&maxlag=5&generator=search&gsrnamespace=6&gsrlimit=15`.
  - For videos: `gsrsearch=filetype:video …` with `prop=videoinfo&viprop=url|size|mime|mediatype|extmetadata|derivatives`.
  - For photos: `gsrsearch=filetype:bitmap …` with `prop=imageinfo&iiurlwidth=1920`.
- **Auth:** none. A `User-Agent` with contact details is mandatory (`WIKIMEDIA_CONTACT` in `.env`). Without it, validation reports `WIKIMEDIA_CONTACT_MISSING` in real mode.
- **Licences:** only public domain, CC0 and CC BY are accepted (`classifyLicense`). Anything unclear is rejected and logged.
  - Credit lines (author, licence and link, source page, changes) go into `visuals.descriptionCredits`. The YouTube Upload node appends them to the description (`appendMediaCredits`), and the rendered video's description also includes them.
- **Rate limits:** a process-wide `WikimediaGate` keeps API requests serial, at least 0.5 s apart, with a 5 s pause after slow responses. It honours `Retry-After` (429/503, `maxlag`, `ratelimited`). Downloads are capped at 2 concurrent and 20 Mbps.
- **Caching:** search responses are cached for 24 h in `ProviderResponseCache`, and files under `stock-cache/wikimedia/`. A per-run request cap (`wikimediaMaxRequests`) bounds usage.
- **Processing:** WebM/Ogg/MOV/MP4 are converted to H.264 at the frame size with FFmpeg. Photos are pre-rendered into clips with an eased zoom or pan (`stillMotionFilter`).
- Scheduled runs are allowed. Demo mode uses the demo renderer and sends no request. Real mode never falls back to demo footage. See [wikimedia-commons.md](wikimedia-commons.md).

## Local Stock Media Library (no external API)

- Adapter: `packages/provider-adapters/src/local-library.ts`. It is pure: tokenising, scoring, `selectLibraryMedia`, `trimWindow` and `fitFilter`. Handler: `libraryClips` in `apps/api/src/engine/handlers/video.ts`.
- Media comes from `MediaAsset` rows with `source = 'library'`, owned by the workflow owner and uploaded through `/api/media-library`. Uploads are checked by content sniffing, FFprobe and SHA-256 de-duplication.
- Scenes are matched by keywords from Gemini's `visualPrompt`, narration and title against each item's tags, title, category and description. Ties and variety are handled by a tie-break seeded by the execution id and by penalties for recent use.
- FFmpeg trims (`-ss`, or `-stream_loop` for short clips), then scales, crops and sets fps with `scale=…:force_original_aspect_ratio=increase,crop=…`. Output is H.264 without audio. Photos go to the renderer's Ken Burns path.
- The provider runs in demo mode too (it is local and free) and needs no credential. `validateWorkflow` reports `MEDIA_LIBRARY_EMPTY` / `MEDIA_LIBRARY_SMALL` from a library summary, so an empty library stops a run before any node executes.
- Each clip records the user's licence, attribution and source URL in its asset and in the video's `sources`. See [media-library.md](media-library.md).

## Piper TTS (local, free)

Verified on 2026-12-08 against piper-tts 1.8.0 and 1.9.0 (`python -m piper --help`), the PyPI metadata and the official voice catalogue. **This is the only provider that was executed for real during development**: real synthesis on Windows 11, Python 3.14.7, voice `en_US-ljspeech-medium`. Full guide: [piper-tts-setup.md](piper-tts-setup.md).

- **Runtime:** `.local/piper/venv` (created by `npm run setup:piper`), started as `python -m piper` with `spawn()` and no shell. The narration is written to **stdin**; the command line carries only paths and numbers. The child environment is minimal, with no secrets.
- **Pinned version:** 1.8.0. Windows Smart App Control blocks the unsigned `espeakbridge.pyd` of 1.9.0, which has no reputation yet, and allows 1.8.0's. The flags used are identical in both.
- **Flags:** `--model`, `--config`, `--output-file`, `--length-scale` (= 1 / speaking rate, rate 0.5–2), `--sentence-silence`, `--volume`.
- **Output:** 16-bit PCM WAV at the voice's sample rate. Each scene is converted to 48 kHz stereo with optional `loudnorm`. Durations are measured with FFprobe.
- **Voices:**
  - Installed from https://huggingface.co/rhasspy/piper-voices only, with size and MD5 checked against `voices.json`. The catalogue publishes MD5, not SHA-256.
  - A reviewed list with licences is `PIPER_VOICE_CATALOG`. The default is `en_US-ljspeech-medium` (public domain).
  - `en_US-lessac-medium`, `en_US-ryan-medium`, `en_GB-alan-medium` and `en_US-amy-medium` are not cleared for commercial use.
- **Cost:** `ApiUsage` rows with `provider: piper`, characters, audio seconds and `estimatedCost: 0`. There is no budget check, because there is no external API.
- **Failure:** clear `validation` errors (not installed, voice missing, empty or too-long narration, invalid audio), `timeout` (retried) and `cancelled`. **No fallback to a paid provider.**

## Google Cloud Text-to-Speech

- REST `POST https://texttospeech.googleapis.com/v1/text:synthesize`, authenticated with the `X-Goog-Api-Key` header (never in the URL). MP3 audio is synthesised per scene. Voice, language, speaking rate and pitch are configurable.
- Usage is counted in characters.

## YouTube (Data API v3)

- **OAuth:** authorisation-code flow with PKCE (S256). The scopes are `youtube.upload` and `youtube.readonly`, requested with `access_type=offline` and `prompt=consent`.
  - The state is a 32-byte random value. It is stored as a sha256 hash, single use, expires after 10 minutes and is bound to the user.
  - Tokens are encrypted with AES-256-GCM. The channel is fetched (`channels.list?mine=true`) and must be confirmed in the UI.
- **Upload:** resumable protocol.
  1. `POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status` creates the session URI. It is stored encrypted **before** any bytes are sent.
  2. The file is sent in chunks with `Content-Range`. A `308` response means "resume from the `Range` header".
  3. After an interruption, the next attempt sends `PUT` with `Content-Range: bytes */total` to learn the server state, then continues.
  4. If the final response is lost, the upload is marked `UNCERTAIN`. On retry it is reconciled through the session status, or by searching the channel's recent uploads. It is **never** blindly uploaded again.
- **Metadata:** title, description and tags come from Gemini, can be edited at approval, and are limited by YouTube's rules (no `<` or `>`, title ≤ 100 chars, tags ≤ 500 chars in total).
  - Default `privacyStatus: private`. Also set: `selfDeclaredMadeForKids`, `containsSyntheticMedia`, the category, and an optional `publishAt` (requires private).
- **Thumbnail:** `thumbnails.set`. This requires a verified channel; a failure is logged and does not fail the upload.
- **Policies:** unverified API projects can upload only private videos. The daily quota is limited; check Google's quota calculator.

## Storage

- **local:** files under `STORAGE_LOCAL_ROOT`, keyed `executions/<id>/…`. Path traversal is rejected.
- **s3:** any S3-compatible endpoint (AWS S3, Cloudflare R2, MinIO, or Google Cloud Storage via HMAC interoperability keys).

## Demo implementations

- The demo implementations return deterministic content built from the prompt and topic.
- Clips are generated colour cards marked "DEMO VISUAL", and speech is replaced by tones or silence.
- Uploads are simulated with `demo_…` ids and no URL; their publication status is `SIMULATED`.
- `demoFailureMode` on the YouTube node exercises `network_error`, `response_lost` and `quota_exceeded`.
- `demoFailureRate` in Settings injects random transient failures.
