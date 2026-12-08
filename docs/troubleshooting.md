# Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `Invalid environment configuration` on start | Run `npm run check:env`. It creates `.env` with random secrets and reports the invalid keys. |
| `Can't reach database server` | Start `npm run services:db` (embedded PostgreSQL on :5433) or fix `DATABASE_URL`. Then run `npm run db:deploy`. |
| Embedded PostgreSQL will not start | Another instance holds the port or the data directory. Stop it, or delete `.local/pgdata` (**this erases the dev data**). |
| Executions stay `QUEUED` | With `QUEUE_DRIVER=bullmq`, start a worker (`npm run dev:worker`) and check Redis. For single-process dev, use `QUEUE_DRIVER=inline`. |
| `The worker process requires QUEUE_DRIVER=bullmq` | The worker is not used in inline mode; the API runs jobs itself. |
| Redis on Windows | Memurai: `winget install Memurai.MemuraiDeveloper` in an **elevated** terminal, or Docker/WSL. |
| Scheduled run skipped | The overlap policy is `skip` and another execution holds the lock. This includes one **waiting for approval**. Approve or reject it, or switch to `queue`. |
| `Could not start FFmpeg` | Install FFmpeg and set `FFMPEG_PATH`/`FFPROBE_PATH`, or reinstall dependencies so that `ffmpeg-static` downloads its binary. |
| `No TrueType font found` | Set `FONT_FILE` to a `.ttf` file, for example `/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf`. |
| Gemini node: `failed schema validation` | The model returned JSON that does not match the content schema. Retry, raise `maxOutputTokens`, or simplify the prompt. The log shows which fields failed. |
| `CREDENTIAL_REQUIRED` in validation | Real mode needs a credential on that node. Add one under Credentials, or set the node's provider to `demo`. |
| `Budget … would be exceeded` | Raise or clear the limits in Settings → Budget, or wait for the next day or month. |
| YouTube `redirect_uri_mismatch` | The redirect URI in Google Cloud Console must equal `{API_URL}/api/integrations/youtube/callback` exactly. |
| `Google did not return a refresh token` | Remove the app at myaccount.google.com → Security → Third-party access, then connect again. |
| YouTube upload `quotaExceeded` | The daily quota is used up. The node fails without retrying; retry the execution the next day. |
| Upload `UNCERTAIN` | The final response was lost. Retrying the execution reconciles it against YouTube first. If it still cannot be verified, check the channel manually, then use **Reset upload** on the video page (typed confirmation). |
| Videos uploaded as private although public was chosen | Unverified Google API projects are restricted to private uploads until the audit is passed. |
| `403 Missing CSRF header` from scripts | Send `X-Studio-CSRF: 1`, plus an `Origin` equal to `FRONTEND_URL` if you send one. |
| Integration tests cannot start PostgreSQL | Port 5434 is in use. Set `TEST_DB_PORT`, or point `TEST_DATABASE_URL` at an existing database. |
