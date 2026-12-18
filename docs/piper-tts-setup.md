# Piper TTS: free local voiceover

[Piper](https://github.com/OHF-Voice/piper1-gpl) is a fast neural text-to-speech engine that runs on your own computer. AI Workflow Studio uses it as a voiceover provider. **Piper needs no API key, no billing account and no cloud service.** Narration text and audio never leave the machine. The internet is only used once, to install Piper and download voice models.

Verified on Windows 11 on 2026-12-08 with Python 3.14.7, piper-tts **1.8.0** and the voice `en_US-ljspeech-medium`.

## Contents

1. [Requirements](#1-requirements)
2. [Install](#2-install-windows)
3. [Use Piper in a workflow](#3-use-piper-in-a-workflow)
4. [Voice preview and tests](#4-voice-preview-and-tests)
5. [Voices and licences](#5-voices-and-licences)
6. [Configuration](#6-configuration-env)
7. [How it works](#7-how-it-works)
8. [Troubleshooting](#8-troubleshooting)
9. [Offline use, uninstalling, Docker](#9-offline-use-uninstalling-docker)

## 1. Requirements

| Item | Details |
| --- | --- |
| OS | Windows 10/11 x64. Linux and macOS also work; the setup script is Windows-only, so see [Docker and other systems](#docker-and-other-systems). |
| Python | **3.11–3.14**, 64-bit. Piper's dependency `onnxruntime` 1.32 ships Windows wheels only for these versions. |
| Disk | About 300 MB for the virtual environment, plus about 61 MB per medium-quality voice (114 MB for "high"). |
| CPU | Any modern x64 CPU. Synthesis takes about 2–3 s for 8 s of speech on a laptop, including model loading. |

**Python is missing?** Install it from https://www.python.org/downloads/windows/ and tick **"Add python.exe to PATH"**, or run `winget install Python.Python.3.13`. Nothing else needs to be installed system-wide.

## 2. Install (Windows)

Run this in the project folder (PowerShell or the VS Code terminal):

```powershell
npm run setup:piper
```

The script ([scripts/setup-piper.ps1](../scripts/setup-piper.ps1)) is **idempotent**. Running it again skips every step that is already done. It does the following:

1. Detects Python 3.11–3.14 through the `py` launcher or `python` on PATH.
2. Creates `.local\piper\venv`, a dedicated virtual environment inside the project.
3. Installs the pinned `piper-tts==1.8.0` from PyPI into that venv.
4. Downloads `en_US-ljspeech-medium` (`.onnx`, `.onnx.json`, `MODEL_CARD`) from the official repository https://huggingface.co/rhasspy/piper-voices.
   - It checks every file's **size and MD5** against the official `voices.json`, which publishes MD5 digests rather than SHA-256.
   - Downloads go to `*.part` first and are only renamed after they verify.
5. Validates the voice configuration, synthesises a test sentence, checks the WAV header and reads it with FFprobe.

Install extra voices the same way. For example:

```powershell
npm run setup:piper -- -Voices en_US-ljspeech-medium,en_US-joe-medium
```

To check a voice later with a real local synthesis:

```powershell
npm run test:piper                                  # default voice
npm run test:piper -- -Voice en_US-joe-medium -Text "Hello from Piper."
```

Restart the API after the first install (`npm run dev:api`). With `tsx watch`, saving any API file also restarts it.

### Files

```
.local/piper/           (git-ignored)
  venv/                 Python virtual environment with piper-tts 1.8.0
  models/               <voice>.onnx, <voice>.onnx.json, <voice>.MODEL_CARD
  temp/                 test files and voice previews (previews are deleted after 15 minutes)
```

Workflow narration is stored in the normal application storage (`storage/executions/<id>/voiceover/voice-N.wav`). A cache of synthesised scenes is kept under `storage/tts-cache/piper/`.

### Why piper-tts 1.8.0 and not 1.9.0

piper-tts 1.9.0 (2026-12-03) is the newest release. On this PC, **Windows Smart App Control** blocks its `espeakbridge.pyd` with the error "An Application Control policy has blocked this file". That module is Piper's unsigned eSpeak phonemiser, and Code Integrity event 3077 records the block.

Smart App Control lets unsigned files run when Microsoft's cloud service knows them to be widely used. A five-day-old build has no such reputation yet. The same module from **1.8.0** (2026-09-04) is allowed, and 1.8.0 has the same command-line flags this app uses. The setup therefore pins 1.8.0.

**The setup never changes Windows security settings.** Once 1.9.0 gains reputation, you can try it with the following steps. If its test synthesis fails with the policy error, run `npm run setup:piper` again to go back to 1.8.0.

1. Set `$PiperVersion = '1.9.0'` in the script.
2. Run `npm run setup:piper`.

> **Do not turn Smart App Control off to make Piper work.** On many Windows 11 builds it cannot be turned back on without reinstalling Windows.

## 3. Use Piper in a workflow

1. Open a workflow in the builder and click the **Voiceover** node.
2. Set **Provider** to **Piper TTS — Free / Local**.
   - The credential field reads "The selected provider needs no credential". Piper needs no API key.
   - Google-only fields (language code, voice name, pitch and audio format) are hidden.
3. Choose a **Voice**. The list shows the voices installed on the server. "Default voice" means `PIPER_DEFAULT_VOICE`.
4. Optional settings:
   - **Speaking rate**: Piper supports 0.5–2. It is mapped to Piper's `--length-scale`, which is `1 / rate`.
   - **Pause after each sentence**: Piper's `--sentence-silence`, in seconds.
   - **Settings → Voice volume**: Piper's `--volume`, applied after Piper's peak normalisation.
   - **Settings → Normalise loudness**: FFmpeg `loudnorm` to −16 LUFS per scene. It is on by default.
5. The **Piper TTS (local)** section of the node shows the installation status. It has **Test voice** and **Preview voice** buttons, and a setup link if Piper is missing.
6. Save the workflow, then click **Execute**.

**Output:**
- Piper writes 16-bit PCM WAV, mono, at the voice's sample rate (22,050 Hz for medium voices).
- Each scene is converted to **48 kHz stereo PCM** for the rendering pipeline.
- Pitch, emotion and voice-cloning controls are not shown, because Piper does not support them.

**Piper runs in demo mode too.** It is local and free, so a demo run uses real Piper speech. Demo mode still simulates Gemini, video generation and the YouTube upload. Existing workflows keep their provider: Google Cloud TTS nodes are unchanged, and in demo mode they still produce the silent placeholder.

The run log and the video's sources distinguish the three kinds of narration:

| Narration | `voiceover.provider` | `isDemo` | Log |
| --- | --- | --- | --- |
| Simulated demo narration (silence) | `demo` | `true` | "DEMO voiceover: silent placeholder audio" |
| Actual local Piper narration | `piper` (`local: true`) | `false` | "Piper TTS (local, free) … No external service is called" |
| Real external cloud narration | `google_tts` | `false` | Google Cloud TTS usage with estimated cost |

If Piper fails, the node fails with a clear message. **It never falls back to Google Cloud TTS or any other paid provider.**

## 4. Voice preview and tests

Go to **Integrations → Piper TTS**:

- **Test installation** checks the runtime, the Piper version, the model files, the voice configuration and the default voice. This check alone never marks Piper as working.
- **Test voice** synthesises a real sentence locally and validates it with FFprobe. Piper is shown as **Working** only after a test or preview has produced valid audio.
- **Manage voices** lets you:
  - Preview any installed voice with your own text. The default text is "Welcome to AI Workflow Studio. …", the limit is 600 characters, and there is an audio player and a WAV download.
  - Read installed voices' model cards.
  - Install or remove reviewed voices (admins only).
- **Setup instructions** opens a short version of this guide.

**Preview limits:**
- Editors and admins can generate previews; viewers cannot.
- The limit is 10 previews per minute per user.
- Synthesis runs one at a time (`PIPER_MAX_CONCURRENT_JOBS`).
- Preview audio is served from a random URL that only its creator can open, and it is deleted after 15 minutes.

## 5. Voices and licences

The Piper **engine** is GPL-3.0-or-later. It runs as a separate process and is not linked into this application. **Voice models have their own licences**, taken from each voice's training data. Piper's [LICENSING.md](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/LICENSING.md) and [COMMERCIAL_USE.md](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/COMMERCIAL_USE.md) were reviewed on 2026-12-08. This is not legal advice. The `MODEL_CARD` of the copy you installed is authoritative, and the app shows it under Manage voices.

| Voice | Licence | Commercial use (e.g. monetised YouTube) |
| --- | --- | --- |
| `en_US-ljspeech-medium` (**default**, female) | Public domain, trained from scratch | Yes |
| `en_US-kristin-medium` (female) | Public domain | Yes |
| `en_US-norman-medium` (male) | Public domain | Yes |
| `en_US-john-medium` (male) | Public domain | Yes |
| `en_US-joe-medium` (male) | CC0 (rdh base, CC0) | Yes. Requires Piper ≥ 1.5. |
| `en_US-mike-medium` (male) | CC0 (rdh base) | Yes |
| `en_US-kathleen-medium` (female) | CC0, with a hifi_tts_92 base that is CC BY 4.0 | Yes, with attribution to Hi-Fi TTS |
| `en_GB-cori-high` (female) | Public domain | Yes. 114 MB, slower. |
| `en_GB-alba-medium` (female) | CC BY 4.0 | Yes, with attribution |
| `en_US-lessac-medium` | Lessac Blizzard 2013 licence | **No.** Research only; commercial use of the speech is excluded. |
| `en_US-ryan-medium` | CC BY-NC-SA 4.0 | **No** (non-commercial) |
| `en_US-amy-medium` | Undocumented | **Not cleared** |
| `en_GB-alan-medium` | All rights reserved (Mycroft AI) | **No** |

**Why the default is not `en_US-lessac-medium`:** it was the suggested default, but its licence excludes commercial use of the synthesised speech. That would make it unsuitable for videos published to YouTube. `en_US-ljspeech-medium` is public domain and was trained from scratch, so its whole training chain is unrestricted.

**Other languages:** the official catalogue contains, for example, Hindi (`hi_IN-pratham-medium`, `hi_IN-rohan-medium`, …) and Telugu (`te_IN-padmavathi-medium`, …) voices. **They have not been tested or licence-reviewed here, and this app does not claim to support them.** Some carry restrictive licences: Piper's notes say the IIT Madras licence covers `hi_IN-rohan` and `te_IN-maya`. An admin can install any catalogue voice with `npm run setup:piper -- -Voices <id>` after reading its MODEL_CARD. It then appears in the voice list with "Licence unclear".

**Adding voices:**
- **Integrations → Piper TTS → Manage voices → Install** (admins only, reviewed voices). Downloads come only from `huggingface.co/rhasspy/piper-voices`, and redirects are only followed to Hugging Face hosts. Files are verified by size and MD5, and the action is audited.
- Or run `npm run setup:piper -- -Voices <id>`.
- Removing a voice deletes its three files. The default voice cannot be removed.

Voices are never installed automatically. The setup script installs only the default voice unless you name others.

## 6. Configuration (`.env`)

All settings are optional; the defaults work after `npm run setup:piper`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PIPER_ENABLED` | `true` | `false` hides nothing but makes every Piper action fail with "disabled". |
| `PIPER_HOME` | `./.local/piper` | Folder with `venv/`, `models/`, `temp/`. Relative paths are resolved from the repository root; paths with spaces (OneDrive) are fine. |
| `PIPER_MODELS_DIR` | *(empty = `<PIPER_HOME>/models`)* | Voice model folder. |
| `PIPER_EXECUTABLE` | *(empty = project venv)* | A `python.exe` (the app runs `python -m piper`) or a standalone `piper` executable. |
| `PIPER_DEFAULT_VOICE` | `en_US-ljspeech-medium` | Voice used when a node leaves "Voice" on default. |
| `PIPER_TIMEOUT_MS` | `120000` | Maximum time per synthesis (one scene). |
| `PIPER_MAX_CONCURRENT_JOBS` | `1` | Concurrent Piper processes per API or worker process. Piper is CPU-heavy. |
| `PIPER_MAX_CHARS` | `5000` | Maximum narration characters per scene. Previews are limited to 600. |

## 7. How it works

- **Process:**
  - The API spawns `python -m piper --model … --config … --output-file … --length-scale … --sentence-silence … --volume …` with `spawn()` and **no shell**.
  - **Narration is written to stdin**, never to the command line, so text cannot inject arguments or commands.
  - The child process gets a minimal environment (`PATH`, `SYSTEMROOT`, temp folders and `PYTHONUTF8=1`), so database URLs, keys and other secrets are not passed on.
- **Validation:**
  - Voice ids must match `xx_YY-name-quality` and be installed, so paths cannot be traversed.
  - Narration has control characters removed and is length-checked.
  - The WAV header is parsed and FFprobe confirms the audio stream.
  - Errors shown to users contain no local paths.
- **Per scene:**
  1. Synthesise.
  2. FFmpeg `loudnorm` (optional), then resample to 48 kHz stereo PCM.
  3. Measure the real duration with FFprobe.
  4. Store the audio as an execution asset.
  5. Record usage.
  - Scene order follows the script.
  - A scene with empty narration keeps its planned duration without speech, and a warning is logged.
- **Synchronisation:**
  - The rendering timeline uses the **measured** narration length plus 0.35 s for each scene. The same timeline drives video clip lengths, transitions, the narration track (padded with silence) and subtitle cue boundaries.
  - Narration is **never cut** to fit a planned duration.
  - If the total narration differs from the script's planned duration by more than 25 %, the log says so ("Scenes follow the measured narration (speech is never cut), so the video will run about N s"). The video then follows the narration.
- **Subtitles:**
  - SRT and WebVTT cue boundaries follow the measured scene audio.
  - Timing **within** a scene is estimated, not word-aligned. Piper's CLI does not output word timestamps, and its experimental phoneme alignments are not used. The app labels this as "estimated within a scene".
- **Mixing:**
  - The existing renderer mixes the narration with background music (volume, fades, loop).
  - **Ducking** (`sidechaincompress`) is applied, because Piper output counts as real narration.
- **Cancellation and timeouts:**
  - Cancelling a run kills the Piper process.
  - Queued synthesis waiting for a slot is released.
  - Partial files are deleted after the process has exited.
  - A timeout is reported as `timeout` and is retried by the node's retry policy. A missing installation, a missing voice or corrupted output is a `validation` error and is not retried.
- **Retries:** synthesised scenes are cached by a hash of the voice model, the settings and the text (`storage/tts-cache/piper/`). Retries and re-runs reuse audio already produced instead of synthesising again.
- **Queues:**
  - Works with the inline queue and with BullMQ. The node runs on the `ai` queue.
  - The concurrency limit applies per process. With separate workers, each worker allows `PIPER_MAX_CONCURRENT_JOBS` Piper processes.
  - Synthesis runs in a child process, so the Node.js event loop stays responsive.
- **Cost tracking:**
  - Each scene writes an `ApiUsage` row: `provider: piper`, `operation: local_synthesis` (or `local_synthesis_cached` / `local_synthesis_failed`), characters, audio seconds and **`estimatedCost: 0`**.
  - Processing time per scene is in the execution log metadata.
  - Piper never calls the budget check, because it has **no external API cost**. Electricity and hardware costs are yours and are not estimated.

## 8. Troubleshooting

| Symptom | Fix |
| --- | --- |
| Node error "Piper TTS is not installed" | Run `npm run setup:piper`, then restart the API. |
| "Python 3.11-3.14 was not found" | Install Python (see [Requirements](#1-requirements)) and open a new terminal. |
| "An Application Control policy has blocked this file" | Smart App Control blocked an unsigned Piper module. Keep the pinned 1.8.0 (re-run `npm run setup:piper`). Do not disable Smart App Control. |
| "Piper voice "…" is not installed" | Install it (Manage voices, or `npm run setup:piper -- -Voices <id>`) or choose another voice. |
| "Voice configuration is invalid / Model file is incomplete" | Re-run the setup. Files that fail MD5 are downloaded again. |
| "Piper did not finish within 120 s" | Very long narration or a slow CPU. Raise `PIPER_TIMEOUT_MS` or shorten scenes. |
| "Narration is N characters; the limit is …" | Shorten the scene or raise `PIPER_MAX_CHARS`. |
| Speech sounds rushed or slow | Adjust **Speaking rate** (0.5–2) and **Pause after each sentence**. |
| Status says "Installed · not tested" | Click **Test voice** on the Integrations page. |
| Status "Last test failed" | The message shows Piper's last error lines, with paths removed. Run `npm run test:piper` for details. |

## 9. Offline use, uninstalling, Docker

### Offline use

After `npm run setup:piper`, synthesis needs no internet. Previews, tests and workflow narration all run locally. Installing new voices needs internet, but only to reach huggingface.co.

### Uninstalling

1. Set every Voiceover node back to another provider.
2. Delete the `.local\piper` folder.
3. Optionally set `PIPER_ENABLED=false`.

Nothing was installed system-wide, so nothing else needs removing. Cached scene audio under `storage/tts-cache/piper/` can also be deleted.

### Docker and other systems

The setup script is for Windows. The API itself is cross-platform: on Linux it looks for `<PIPER_HOME>/venv/bin/python`. Equivalent manual steps on Linux or macOS:

```bash
python3 -m venv .local/piper/venv
.local/piper/venv/bin/pip install piper-tts==1.8.0
mkdir -p .local/piper/models && cd .local/piper/models
curl -LO https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ljspeech/medium/en_US-ljspeech-medium.onnx
curl -LO https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ljspeech/medium/en_US-ljspeech-medium.onnx.json
curl -L -o en_US-ljspeech-medium.MODEL_CARD https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ljspeech/medium/MODEL_CARD
```

In a container image, add these steps (with `python3`, `python3-venv`) and mount or bake in `.local/piper/models`. **Docker is not installed on the development machine, so Piper in Docker has not been tested.** Treat it as unverified.
