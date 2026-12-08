# Provider integrations

The adapters live in `packages/provider-adapters`, and each one has a demo implementation. **Status:** each real adapter was written against the official documentation, verified on 2026-12-07. **None has been executed against the live service yet**, because no credentials were available during development. Treat the first real run of each provider as a verification step: start with a private upload and a low budget.

## Gemini (text, structured output)

- SDK `@google/genai`: `ai.models.generateContent({ model, contents, config: { systemInstruction, temperature, maxOutputTokens, responseMimeType: 'application/json', responseSchema } })`.
- The schema is `videoContentJsonSchema` (a hand-written subset of JSON Schema). The response is validated with `videoContentSchema` (Zod) through `parseVideoContent`. Invalid output fails the node with a `validation` error, which is not retried.
- Token usage comes from `usageMetadata` and is turned into an estimated cost with the admin prices.
- The connection test (`models.get`) is a metadata call with no generation.
- The default model is `GEMINI_MODEL` (`gemini-3.5-flash-lite`). The node offers a model list.

## Google video generation

- Model `gemini-omni-1.2-flash` through the Interactions API: `interactions.create({ model, input, background: true, response_format: { type: 'video', … } })`, then `interactions.get(id)` polling, and `interactions.cancel(id)` on cancellation.
- Limits used: 3–15 s per clip, 16:9 or 9:16, 720p or 1080p. Longer scenes are split into several clips.
- The operation id is stored in `ProviderOperation` **before** polling, so a restarted worker resumes the same paid operation instead of submitting a new one.
- Veo 3.1 preview models were retired on 2026-10-22, so the default does not use them.

## Pexels (stock footage)

- `GET https://api.pexels.com/videos/search` with the `Authorization` header set to the key. The best-matching HD file for each scene is downloaded and cached in storage.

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
