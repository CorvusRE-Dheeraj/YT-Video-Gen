# Local Stock Media Library

A Video Generation provider that builds videos from **your own licensed MP4 clips and photos**. It makes no request to Pexels, Pixabay or any other stock service, so it works in scheduled and webhook runs. It also works in demo mode, because everything happens locally with FFmpeg.

## 1. Add media (Settings → Media library)

1. Open **Settings → Media library** (`/settings?tab=media`).
2. In **Add stock footage**, select one or more files:
   - MP4 (H.264/H.265 in an MP4 container) up to 1 GB, 1 s to 30 min long.
   - PNG, JPEG or WebP photos up to 40 MB.
   - At least 240 px on the short side. 1080 px or more is recommended for Full HD output.
3. Fill in the details. They apply to every file in the upload.

   | Field | Purpose |
   | --- | --- |
   | Title | Defaults to the file name. Used for matching. |
   | Category | One word or short phrase (`technology`, `nature`). A node can be limited to one category. |
   | Tags | Comma-separated words describing what is visible. **Scenes are matched mainly on tags.** |
   | Description | Free text, also used for matching. |
   | Licence / rights | **Required.** For example: own footage, purchased licence number, CC0. |
   | Attribution, Source URL | Optional. Written into the video's credits and sources. |

4. Click **Upload**.

The server checks each file before accepting it:

- The file type is read from its contents, not its extension.
- FFprobe measures width, height and duration, and the file is rejected if it falls outside the limits above.
- Duplicate files are detected by SHA-256 and rejected.

You can search, filter, edit or remove items in the grid below the upload card. Removing an item never affects videos that were already rendered.

The library belongs to each user: a workflow uses the library of the user who owns the workflow.

## 2. Use it in a workflow

On the **Video Generation** node, set the provider to **Local Stock Media Library (your licensed uploads, no API)**. No credential is needed. The node panel shows how many items are usable and warns when the library is empty or small.

| Option | Default | Meaning |
| --- | --- | --- |
| Resolution | 1080p | Minimum preferred source resolution. The final render is always 1920×1080 (16:9) or 1080×1920 (9:16), as chosen by the Prompt node's *Video format*. |
| Library category | (all) | Use only items in this category. |
| Also use photos (slow zoom) | on | Photos are animated with a Ken Burns zoom. |
| Fail when a scene matches no tags | off | If off, unmatched scenes use the best available item (and a warning is logged). If on, the run fails with the list of unmatched scenes. |
| Extra stock search keywords | (none) | Added to every scene's keywords. |

The library connects to the rest of the pipeline unchanged: Gemini script → **Video Generation (library)** → Voiceover (Piper or Google) → Subtitles → Background music → Render → Thumbnail → Approval → YouTube Upload.

## 3. How media is selected

For each scene that Gemini writes, the provider:

1. Collects keywords from the scene's `visualPrompt` (weight 3), the extra stock search keywords (2), the narration (1) and the video title (0.5). It removes stop words and stems the rest.
2. Scores each eligible item on several factors:
   - keyword relevance against its tags, title, category, description and file name;
   - orientation fit (portrait media is preferred for 9:16);
   - resolution, media type and duration fit;
   - a penalty for reusing an item within the run, and a smaller penalty for items used in the workflow's last 3 runs;
   - a tie-break seeded by the execution id.
3. Cuts a window from the chosen clip that is long enough for the scene. Long clips get a different start point in each run, and short clips loop. FFmpeg then scales, centre-crops, resizes and re-encodes the window to the output frame at 30 fps with no audio.
4. Hands the clips to the Render node, which assembles them with the voiceover, subtitles, music and transitions into a real H.264 + AAC MP4.

Selection is **keyword based**. It does not look at the pixels, so good tags matter.

## 4. Validation before a run starts

When a workflow uses the library, validation checks it before any node runs (and before any paid Gemini call):

- **Empty library**, or no usable item in the chosen category: error `MEDIA_LIBRARY_EMPTY`.
  - Manual runs and activation are refused with a clear message.
  - Scheduled runs are recorded as **FAILED** without running any node.
- **Fewer than 3 usable items:** warning `MEDIA_LIBRARY_SMALL`. Videos will repeat footage.

## 5. Scheduling (for example every 10 minutes)

Use the Schedule trigger with *Every 10 minutes*. Two existing safeguards still apply:

- **Overlap policy `skip`:** a new run is skipped while the previous one holds the workflow's execution lock, including while it waits for approval.
- **No duplicate uploads:**
  - Each scheduled time slot can create only one execution (idempotency key).
  - Each generated video can have only one YouTube upload.

Keep YouTube privacy **private** while testing.

Before running unattended, read the warnings in [connecting-real-services.md](connecting-real-services.md#local-stock-media-library-no-stock-api). They cover YouTube API quota, Gemini cost per run and repetitive content.

## Storage and data

- Files are stored under `library/<ownerId>/<sha256>.<ext>` in the configured storage (local or S3).
- Metadata is stored in `MediaAsset` with `source = 'library'`. The columns `title`, `description`, `category` and `tags` were added by migration `20261214140000_media_library_metadata`, which is additive only.
- API endpoints, all owner-scoped and audited (writes need the EDITOR role):
  - `GET /api/media-library`, `GET /api/media-library/summary`
  - `POST /api/media-library` (multipart: `file` plus the fields above)
  - `PATCH /api/media-library/:id`, `GET /api/media-library/:id/file` (range requests supported), `DELETE /api/media-library/:id`
