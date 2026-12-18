# Connecting real services

This guide connects Gemini, Pexels, Pixabay, voiceover (free local Piper TTS or Google Cloud Text-to-Speech), YouTube and Redis. **Everything here can be done while the app stays in demo mode.** Demo-mode workflows never call these services, and adding credentials does not change that.

Paid calls can start in only two ways:

- you switch **Settings → General → Real mode** on, or
- you click a credential's **Test** button. Test buttons make one free metadata request each (Gemini `models.get`, the TTS voice list, one curated Pexels photo, one small Pixabay image search, the YouTube channel list). They never generate content.

## Where each credential goes

| Service | Where you enter it | Stored as | Used by node |
| --- | --- | --- | --- |
| Gemini API key | App: **Credentials → Add credential → Google Gemini API** | Encrypted in the DB | Google Gemini. Also Video Generation with the provider "Google video generation". |
| Pexels API key | App: **Credentials → Add credential → Pexels** | Encrypted in the DB | Video Generation with the provider "Licensed stock video (Pexels)" or "Image-based video (Pexels photos)" |
| Pixabay API key | App: **Credentials → Add credential → Pixabay API** | Encrypted in the DB | Video Generation with the provider "Licensed stock video (Pixabay)" or "Image-based video (Pixabay photos)" |
| Google Cloud TTS API key | App: **Credentials → Add credential → Google Cloud Text-to-Speech** | Encrypted in the DB | Voiceover with the provider "Google Cloud Text-to-Speech" |
| Wikimedia Commons contact | **`.env`**: `WIKIMEDIA_CONTACT` (your email or website; no API key) | Server configuration only | Video Generation with the provider "Wikimedia Commons (Free Stock Media)" |
| Local Stock Media Library | **Nothing to enter.** Upload licensed media under **Settings → Media library**. | Files in storage, metadata in the DB | Video Generation with the provider "Local Stock Media Library" |
| Piper TTS (local) | **Nothing to enter.** Run `npm run setup:piper` once. | Local files in `.local/piper` | Voiceover with the provider "Piper TTS — Free / Local" |
| YouTube OAuth client ID and secret | **`.env`**: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Server configuration only | Enables the **Connect YouTube channel** button |
| YouTube channel authorisation | App: **Integrations → YouTube → Connect YouTube channel** | Encrypted OAuth refresh token in the DB | YouTube Upload |
| Redis | **`.env`**: `REDIS_URL`, `QUEUE_DRIVER=bullmq` | Server configuration only | Job queue (not a provider) |

**Important: a saved credential is not used automatically.** In real mode, each node uses only the credential selected for it:

1. Open the workflow in the builder.
2. Click the node.
3. In the **Parameters** tab, choose the credential in the **Credential** section.
4. Save the workflow.

If the node needs a credential and none is selected, it fails with "no credential selected".

Never put API keys in `.env`, workflow configuration, prompts or the HTTP node. `.env` is git-ignored, and `.env.example` must contain placeholders only.

---

## 1. Gemini (text and, optionally, video generation)

1. Sign in to Google AI Studio and create an API key. If you can, restrict it to the Generative Language API.
2. In the app, go to **Credentials → Add credential**. Choose **Google Gemini API**, give it a name (for example "Gemini – personal") and paste the key. Save it; the key is encrypted at rest and shown masked afterwards.
3. Optional check: on **Integrations → Gemini**, use **Test a key without saving**, or click **Test** next to the saved credential. Both are free metadata calls.
4. In the builder, select the **Google Gemini** node and choose the credential under **Parameters → Credential**.
5. Optional: to use Google video generation, set the **Video Generation** node's provider to "Google video generation (Gemini Omni)" and select the same Gemini credential. **This is the most expensive step in the workflow.** Clips are billed per generated second.

The default models are `GEMINI_MODEL=gemini-3.5-flash-lite` and `GOOGLE_VIDEO_MODEL=gemini-omni-1.2-flash` in `.env`. Both were verified against Google's docs on 2026-12-07.

## 2. Pexels (free stock video and photos)

1. Create a Pexels account and request an API key at pexels.com/api.
2. Go to **Credentials → Add credential → Pexels**, paste the key and save. Click **Test** if you want to check it (one free request).
3. In the builder, set the **Video Generation** node's provider to "Licensed stock video (Pexels)" or "Image-based video (Pexels photos)", then select the Pexels credential.

Pexels is free, but the API has rate limits. Media is used under the Pexels License. If Pexels is not issuing new API keys, use Pixabay instead (section 3).

## 3. Pixabay (free stock video and photos)

Pixabay is an alternative to Pexels. Its API is free and needs no billing account.

**Get the key**

1. Create a free account at pixabay.com and log in.
2. Open pixabay.com/api/docs. While you are logged in, your personal API key is shown in the **key (required)** parameter row of the documentation.

**Paste it into the app (this is the only place the key goes)**

3. Go to **Credentials → Add credential**. Set **Type** to **Pixabay API**, enter a name (for example "Pixabay"), and paste the key into **API key**. Click **Save**. The key is encrypted with AES-256-GCM; afterwards only a masked hint such as `••••ef01` is shown.
4. Optional: click **Test** next to the credential on **Credentials** or **Integrations → Pixabay stock media**. This sends one small image search. An invalid key shows "the API key was rejected".

**Use it in a workflow**

5. In the builder, click the **Video Generation** node. Set **Provider** to **Licensed stock video (Pixabay)**, or **Image-based video (Pixabay photos)** for a photo slideshow with a gentle zoom.
6. Under **Credential**, choose your Pixabay credential. Only Pixabay credentials are listed for these providers.
7. Optional settings:
   - **Resolution**: 1080p looks for Full HD footage, 720p for HD.
   - **Use a Pixabay photo when no suitable video is found** (on by default).
   - **Pixabay video type**: all, film or animation.
   - Under **Advanced**: **Extra stock search keywords**, **Safe search**, and **Max Pixabay API requests per run** (default 40).
8. Save the workflow.

**How it works**

- Each scene's search terms come from the scene description (`visualPrompt`) that Gemini writes. The app tries the most specific keywords first, then a broader version, then the video title.
- Videos must match the frame orientation: landscape for 16:9, portrait for 9:16, and any orientation for 1:1, which is centre-cropped. Full HD renditions are preferred, and a clip may not be reused when an alternative exists. For vertical videos, Pixabay has fewer portrait clips, so photos (which can be searched by orientation) are used when no portrait video is found.
- Photos come from `largeImageURL`, which is at most 1280 px. If Pixabay approves your account for full API access, the 1920 px `fullHDURL` is used instead.
- Downloads go to the existing FFmpeg pipeline exactly like Pexels media. Clips are trimmed or looped to each scene's length, and photos get a slow zoom.

**Pixabay's API rules and how the app follows them**

| Pixabay rule (API docs) | What the app does |
| --- | --- |
| "requests must be cached for 24 hours" | Every search response is stored in the database for 24 hours (`ProviderResponseCache`) and reused by every run and process. Cached answers send no request. |
| 100 requests per 60 seconds per key | A per-key limiter stays at 90% of the reported limit, honours `X-RateLimit-*` headers, waits for the window after HTTP 429, and fails with a retryable rate-limit error otherwise. |
| "do not send lots of automated queries" | Pixabay searches only run in executions a person starts (**Execute**, **Retry**, **Regenerate**). **Scheduled and webhook runs stop with a clear message** unless an admin records Pixabay's written permission under **Settings → General → Stock media usage policy**. Each run is also capped by **Max Pixabay API requests per run**. |
| "Systematic mass downloads are not allowed" | Only one file is downloaded per scene, and each file is kept in a storage cache (`stock-cache/pixabay/…`), so it is never downloaded twice. |
| Images must be downloaded, not hotlinked | All media is downloaded to your storage before rendering. The app never embeds Pixabay URLs. |
| "show your users where the images and videos are from" | Every clip records "Video by … on Pixabay" or "Image by … on Pixabay", plus the Pixabay page URL. These appear in the execution log and under **Videos → Sources & licensing**. Consider crediting Pixabay in your YouTube description too. |

Downloads are only accepted over https from Pixabay hosts, including redirects. Each file must have the expected content type and stay under a size limit (200 MB for videos, 25 MB for images), and FFprobe must be able to read it. A missing or broken file is skipped and the next candidate is tried. Network errors and rate limits are retried by the node's retry policy; thanks to the cache, a retry does not repeat searches or downloads.

Pixabay media is free to use under the Pixabay Content License. Do not redistribute clips on their own (unaltered, "standalone"), and avoid content showing recognisable people or brands in a misleading or offensive way.

## Wikimedia Commons (free stock media, no API key)

Also suitable for **fully automatic scheduled runs**. It needs no key, account or billing.

1. Put your email address or website in `.env`: `WIKIMEDIA_CONTACT=you@example.com`. Wikimedia's User-Agent policy requires contact details. Then restart the API.
2. Set the Video Generation node's provider to **Wikimedia Commons (Free Stock Media)**. No credential is needed.

Only public domain, CC0 and CC BY files are used, and credits go into the YouTube description automatically. Full guide: [wikimedia-commons.md](wikimedia-commons.md).

## Local Stock Media Library (no stock API)

For **fully automatic scheduled runs**, you can also use your own licensed footage instead of Pexels or Pixabay. Pexels has paused new keys, and Pixabay asks for human-initiated use.

1. Upload MP4s and photos with tags, category and licence under **Settings → Media library**.
2. Set the Video Generation node's provider to **Local Stock Media Library**. No credential is needed.

This makes no external request, and validation stops a run before any node (and before Gemini) when the library is empty. Full guide: [media-library.md](media-library.md).

Before you activate a frequent schedule in real mode, check these:

- **YouTube API quota.** Every upload consumes a large share of the project's daily YouTube Data API quota. A 10-minute schedule (up to 144 runs a day) will exceed the default quota quickly. Check the current costs in Google's quota calculator, and request more quota or schedule less often.
- **Gemini cost.** Each real-mode run makes paid Gemini calls (script and metadata). Set **Settings → Budgets** (daily cost and maximum videos per day) before you leave a schedule running.
- **YouTube policies.** Many near-identical videos built from the same clips can be treated as repetitive or reused content. Keep uploads **private** while testing.
- **Library size.** Upload enough varied, well-tagged footage. With fewer than 3 items, the node warns that scenes will repeat.

## 4. Voiceover: Piper TTS (free, local; recommended) or Google Cloud Text-to-Speech

### 4a. Piper TTS (no API key, no billing)

Piper runs on your own computer. There is no credential to enter, and narration never leaves the machine.

1. In the project folder, run `npm run setup:piper`. It installs Python packages into `.local\piper\venv` and downloads the public-domain voice `en_US-ljspeech-medium`, verified by MD5.
2. Restart the API, then go to **Integrations → Piper TTS → Test voice**.
3. In the builder, open the **Voiceover** node, set **Provider** to **Piper TTS — Free / Local** and pick a voice.

Piper also works in demo mode, because it makes no external request and costs nothing. Full guide, including voice licences and Windows Smart App Control: [piper-tts-setup.md](piper-tts-setup.md).

### 4b. Google Cloud Text-to-Speech (requires a billing account)

1. In Google Cloud Console, create or choose a project and attach a billing account. TTS has a free monthly tier; usage above it is billed.
2. Enable the **Cloud Text-to-Speech API** for that project.
3. Under **APIs & Services → Credentials**, create an **API key** and restrict it to the Cloud Text-to-Speech API.
4. In the app, go to **Credentials → Add credential → Google Cloud Text-to-Speech**, paste the key and save. **Test** lists the available voices, which is free.
5. In the builder, select the **Voiceover** node, choose the credential, and set the voice, language, rate and pitch.

## 5. YouTube (OAuth and upload)

This has two parts: register an OAuth client (server configuration), then authorise your channel (in the app).

**A. OAuth client in Google Cloud Console** (the same project is fine)

1. Enable the **YouTube Data API v3**.
2. Configure the **OAuth consent screen**: user type **External**, publishing status **Testing**, and add your own Google account as a **test user**.
3. Under **Credentials → Create credentials → OAuth client ID**, choose application type **Web application**.
4. Add this **Authorized redirect URI**, exactly: `http://localhost:4000/api/integrations/youtube/callback`
5. Copy the client ID and client secret.

**B. Put them in `.env`, never in the UI or in Git**

```env
GOOGLE_CLIENT_ID=<your client id>
GOOGLE_CLIENT_SECRET=<your client secret>
# optional; empty = ${API_URL}/api/integrations/youtube/callback
GOOGLE_REDIRECT_URI=
```

Restart the API (`npm run dev:api`, or `npm run dev` with Redis).

**C. Connect the channel in the app**

1. Go to **Integrations → YouTube** and click **Connect YouTube channel**. Sign in with the test-user account and grant the `youtube.upload` and `youtube.readonly` scopes. You return to Integrations with "YouTube channel connected".
2. Check that the channel name shown is the one you expect. **Test** calls `channels.list`, which is free and only reads data.
3. In the builder, select the **YouTube Upload** node and choose the channel credential. Keep **Privacy = private**, which is the default.

Limits to know:

- Unverified API projects can upload **private videos only**.
- Uploads use daily YouTube API quota.
- Making a video public requires typing a confirmation in the UI.
- In demo mode, uploads stay simulated (`demo_…` ids with no URL) even after a channel is connected.

## 6. Redis (production-style queue; optional for local use)

Without Redis, the app runs jobs inside the API process (`QUEUE_DRIVER=inline`). That is fine for local use. Use Redis if you want the separate worker process, as in production.

1. Install a Redis-compatible server. Either:
   - run `winget install Memurai.MemuraiDeveloper` in an **elevated (Administrator)** terminal. It installs a Windows service on port 6379. The earlier non-elevated attempt failed with MSI 1603. Or:
   - install Docker Desktop and run `docker compose up -d redis`.
2. Set the following in `.env`:

   ```env
   REDIS_URL=redis://127.0.0.1:6379
   QUEUE_DRIVER=bullmq
   ```

3. Stop the separate `dev:api` / `dev:web` processes and start everything with `npm run dev`. This starts the API, the worker and the web app; the database still runs separately with `npm run services:db`.
4. Check **Settings → System**, or `GET /api/system/health`. The queue should be `ok`, with a worker heartbeat.

To go back, set `QUEUE_DRIVER=inline` and run `npm run dev:api` plus `npm run dev:web` again.

---

## Before switching to real mode (only after explicit approval)

1. **Settings → Pricing:** enter current prices from each provider's official pricing page and tick "I verified these prices today". The app never hard-codes prices; without them, cost estimates are 0.
2. **Settings → Budgets:** set the maximum cost per execution, the daily and monthly budgets, the maximum videos per day and the maximum duration. In real mode, every billable step is checked against these limits.
3. Make sure the demo workflow is **not active** (paused). Otherwise the 6-hour schedule will start paid runs. A scheduled run that uses Pixabay stops with a message unless Pixabay's permission is recorded in Settings.
4. Use a short test: one or two scenes, 720p, a stock or demo video provider first, private upload, with **Require manual approval** turned on in the Approval node.
5. Switch **Settings → General → Real mode** on and confirm the dialog.
6. Run once manually. Review the result at the approval step, then check **Executions** and **Videos**.
7. Switch back to demo mode whenever you want. Credentials stay stored.
