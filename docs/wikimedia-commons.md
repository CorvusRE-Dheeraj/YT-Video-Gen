# Wikimedia Commons (free stock media)

The **Wikimedia Commons (Free Stock Media)** provider of the *Video Generation* node finds real video clips (and, as a fallback, photos) on [commons.wikimedia.org](https://commons.wikimedia.org) for each scene of the Gemini script. It needs no API key, no account, no subscription and no credit card.

## Setup (once)

1. Add your contact details to `.env` (an email address or a website where Wikimedia can reach you):

   ```
   WIKIMEDIA_CONTACT=you@example.com
   ```

   Wikimedia's [User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy) requires an identifiable client with contact details and blocks anonymous ones (HTTP 403). The value is sent only to Wikimedia in the `User-Agent` header (`AIWorkflowStudioBot/0.1.0 (you@example.com) …`). It is never shown in the UI, logs, node outputs or exports.

2. Restart the API (`npm run dev:api`). *Integrations → Wikimedia Commons* now shows **Ready**.

Until the contact is set, workflow validation blocks real-mode runs that use this provider (`WIKIMEDIA_CONTACT_MISSING`). Demo mode never contacts Wikimedia, so the contact is not needed there.

## Using it

1. Open a workflow and click the **Video Generation** node.
2. Set **Provider** to **Wikimedia Commons (Free Stock Media)**. No credential is needed.
3. Optional settings:
   - **Use a licensed photo with zoom/pan when no video matches** (default on).
   - **Resolution**: the footage resolution to prefer (1080p = Full HD). The final video is always rendered at 1920x1080 (16:9) or 1080x1920 (9:16, set by *Video format* in the Prompt node).
   - **Extra stock search keywords** (advanced): added to every search.
   - **Max Wikimedia API requests per run** (advanced, default 30).
   - **When Wikimedia Commons is busy or finds nothing** (default: *Use my Local Stock Media Library*). See [When Commons is busy](#when-commons-is-busy).
   - **Wait before retrying when no media is available** (advanced, 5–60 min, default 15).
4. Connect it as usual: Gemini → Video Generation → (Voiceover, Subtitles, Music, Thumbnail) → Rendering → Approval → YouTube Upload.

## What happens in a run

1. **Search terms.** Gemini writes 2–3 short phrases of plain nouns per scene (`searchKeywords`). They are simplified further: lower case, no punctuation, no filler words such as *cinematic*, *4K* or *footage*, and at most 3 words.
   - Per scene, at most **2 video searches and 1 photo search** are sent, and a phrase already searched in the run is never sent again.
   - Files found for earlier scenes of the run are checked first, so later scenes often need no new search.
2. **Videos first.** For each search the node asks Commons for video files (`filetype:video`), then filters and ranks them:
   - **Licence.** Only public domain, CC0 and CC BY (any version) are accepted. Share-alike (BY-SA), non-commercial, no-derivatives, GFDL/GPL, multi-licensed, contradictory, restricted, non-free and unclear files are rejected and logged with the reason. A CC BY file without a named author is rejected too.
   - **Relevance.** At least one scene keyword must appear in the file's title, description or categories.
   - **Duration.** Between 2 s and 15 min.
   - **Resolution and orientation.** The smallest transcode that meets the target resolution is preferred (Wikimedia asks clients to prefer transcodes over originals). Footage that matches the frame orientation ranks higher.
   - **Variety.** Files already used in this run, or by the workflow's last 5 runs, are avoided when an alternative exists.
3. **Photo fallback.** If no video qualifies, photos are searched the same way and animated with a smooth, eased zoom or pan (varied per scene).
4. **Conversion.** WebM (VP9/VP8), Ogg/Theora, MOV and MP4 files are converted with FFmpeg to H.264 clips at the frame size: trimmed, centre-cropped, scaled, audio removed. Downloads are cached in storage (`stock-cache/wikimedia/…`), so the same file is downloaded only once.
5. **Credits.** Each clip records its creator, licence, licence link, source page and the changes made. The YouTube Upload node appends them to the description:

   ```
   Media credits:
   • "Ocean waves 06" by Jane Doe, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0), via Wikimedia Commons: https://commons.wikimedia.org/wiki/File:… — modified: trimmed, cropped and scaled to 1920x1080, audio removed
   ```

   The rendered video's stored description includes them too, which covers manual publishing. If the description would exceed YouTube's 5000-byte limit, the description text is shortened, never the credits. Public domain and CC0 files are credited as a courtesy.
6. **Failures.**
   - A scene with no suitable media goes through the fallback chain below. If that does not help either, it reuses footage from another scene, with a warning.
   - If Commons answered but nothing at all is found anywhere, the node fails (`not_found`). There is **never** a fallback to demo or simulated footage in real mode.

## When Commons is busy

Commons search sometimes answers `cirrussearch-too-busy-error` ("Search is currently too busy. Please try again later.") when its search cluster is overloaded. Before 2026-12-16 this was treated as a hard error: the node failed within seconds, each of its 3 attempts restarted every search, and the run failed. Now:

1. **Retry with backoff.** These answers are transient: `cirrussearch-too-busy-error`, `maxlag`, `ratelimited`, HTTP 429/502/503/504, and temporary network failures (connection reset, DNS, time-out).
   - A request is retried up to 4 times with exponential backoff and jitter: 2–4 s, 4–8 s, 8–16 s, then 16–32 s (never more than 60 s).
   - A longer `Retry-After` from the server always wins.
   - The node shows **Waiting for provider** while it waits.
2. **Circuit breaker.** If Commons is still busy after that, the API process sends **no new searches for 5 minutes**. The pause applies to all workflows, and cached answers are still used. Rate limits are never bypassed.
3. **Fallback media** for the scenes still missing, in this order:
   1. Files from cached Commons search results that are still valid (24 h), including licensed files already downloaded to `stock-cache/wikimedia/`.
   2. Licence-checked Commons clips that your earlier runs already rendered. They need no request, and their original credit lines are reused.
   3. Your **Local Stock Media Library**, if chosen in the node. Videos are trimmed and fitted, photos get a smooth zoom or pan, and the upload's own licence and attribution go into the credits.

   The node shows **Using fallback media** while it works and **Succeeded · fallback media** when done.
4. **Deferral.** If no usable media exists at all, the node does **not** fail and does not keep calling Commons. It waits (default 15 min, set by *Wait before retrying…*). The execution shows **Waiting for provider**, and the node shows the time of the next attempt.
   - The wait is stored in the database (`NodeExecution.retryAt`), so it survives an API restart. Recovery does not cut it short.
   - Earlier results, including the **Gemini script**, are kept, so Gemini is not called again.
   - The workflow lock stays held, so scheduled runs do not overlap (overlap policy *skip*). The YouTube upload still runs at most once per video.
   - The Video Generation node has 4 attempts. If a wait would pass the execution time limit, the run fails with a clear message instead.

The output records what happened in `visuals.fallback` (`used`, `reason`, scenes) and `selections[].source` (`wikimedia`, `wikimedia_cache`, `previous_run`, `local_library`).

If a run did fail, **Retry** on the execution page starts from the failed node. The earlier node outputs, Gemini included, are reused as checkpoints.

## API etiquette

Verified on 2026-12-15 against API:Etiquette, the Wikimedia robot policy and the live API:

- The documented endpoint `https://commons.wikimedia.org/w/api.php` (GET, `formatversion=2`).
- One API request at a time for the whole server process, at least 0.5 s apart (well under the 5 requests/s guideline). After any response slower than 1 s, the next request waits 5 s.
- `maxlag=5` on every request. Transient answers are retried with bounded, jittered exponential backoff that respects `Retry-After`; after that, searches pause for 5 minutes for the whole process (see [When Commons is busy](#when-commons-is-busy)).
- Search responses are cached for 24 hours in the database (`ProviderResponseCache`), and cached answers are free. A per-run request cap prevents runaway usage.
- Media downloads: at most 2 at a time, capped at 20 Mbps (Wikimedia's limit is 25 Mbps), only over https from `upload.wikimedia.org`, with every redirect checked, content type checked, and size capped (300 MB video, 30 MB image).
- Cancel aborts in-flight requests, downloads and FFmpeg at once.

Scheduled and webhook runs are supported. Unlike Pixabay, Wikimedia allows automated clients that follow these rules.

## Licence notes and limitations

- Licence data comes from Commons' `extmetadata`. Wikimedia itself warns that it can be unreliable for files with several licences, so such files are rejected instead of guessed. You are still responsible for the final use; check the credit links before a public release.
- The automated tests use a stubbed network with responses shaped like the real API, including simulated `cirrussearch-too-busy-error` answers. A limited live check (2 searches, no downloads) succeeded on 2026-12-16.
- Commons has far less footage than commercial stock sites, so niche topics often fall back to photos. Concrete nouns in the script give the best results.
