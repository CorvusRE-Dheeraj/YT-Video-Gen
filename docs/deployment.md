# Deployment

> Deploying the backend to a server or a paid cloud service is a decision for the project owner. Nothing in this repository deploys the backend automatically. The only automatic publication is the static frontend on GitHub Pages (`.github/workflows/pages.yml`), and Docker images pushed to GHCR from `main` (`.github/workflows/docker.yml`); neither starts a server.

There are two supported topologies:

| Topology | Frontend | API | Cookie | Recommended for |
| --- | --- | --- | --- | --- |
| **A. Single host (Docker Compose)** | nginx in the `web` container | same origin (`/api` proxied) | `SameSite=Strict` (default) | Production. Most robust; works in every browser. |
| **B. GitHub Pages + hosted API** | `https://<owner>.github.io/<repo>/` | separate HTTPS host running the Docker backend | `SameSite=None; Secure` | A static UI on Pages. See the browser caveat below. |

A custom domain for both (for example `app.example.com` and `api.example.com`) is a middle ground: they are the same *site*, so `COOKIE_SAMESITE=lax` works and third-party-cookie blocking does not apply.

## A. Docker Compose (single host)

Requirements: Docker Engine 24+ with Compose v2.20+, 2 CPU cores and 4 GB RAM minimum (rendering is CPU-bound), and ports 80/443 (HTTPS profile) or 8080 open.

```bash
git clone https://github.com/CorvusRE-Dheeraj/YT-Video-Gen.git && cd YT-Video-Gen
cp .env.example .env
# Required secrets in .env (generate each; never commit .env):
#   AUTH_SECRET=$(openssl rand -hex 32)
#   ENCRYPTION_KEY=$(openssl rand -hex 32)      # back this up: without it stored credentials are unreadable
#   POSTGRES_PASSWORD=$(openssl rand -hex 16)   # used by compose for the database container
docker compose up -d --build
docker compose ps        # all services healthy
```

Open http://localhost:8080 (or `PUBLIC_URL`). The first account you register becomes the administrator.

### Services

| Service | Image | Notes |
| --- | --- | --- |
| postgres | postgres:17-alpine | `pgdata` volume, healthcheck |
| redis | redis:7-alpine | AOF and `noeviction` (BullMQ requirement); keeps queued jobs and repeatable schedules |
| api | `docker/api.Dockerfile` | Runs `prisma migrate deploy` (never resets data; concurrent runs wait on an advisory lock), then the server. Non-root user under tini. Healthcheck: `/api/system/health`. |
| worker | same image | `node apps/api/dist/worker.js`: node jobs, **scheduled automations (cron)** and the recovery sweep. Runs without any browser open. Healthcheck: its Redis heartbeat. Starts after the API is healthy (migrations applied). |
| web | `docker/web.Dockerfile` | nginx serves the SPA (deep links fall back to `index.html`) and proxies `/api` (SSE buffering off, 300 MB uploads). Healthcheck: `/healthz`. |
| caddy | caddy:2-alpine | Optional, profile `https`: automatic Let's Encrypt certificates. |

The API image contains FFmpeg/FFprobe, the DejaVu font, Python 3 with **Piper TTS 1.8.0** and the public-domain voice `en_US-ljspeech-medium` (downloaded at build time and verified by size and MD5). More voices: `docker compose build --build-arg PIPER_VOICES="en_US-ljspeech-medium en_GB-alba-medium"`, or install them from *Integrations → Piper TTS* (stored in the `piper-voices` volume). Check each voice's licence before commercial use (docs/piper-tts-setup.md).

### Volumes (persistent data)

| Volume | Contents |
| --- | --- |
| `pgdata` | PostgreSQL: users, workflows, executions, encrypted credentials |
| `redisdata` | Queue state and repeatable (scheduled) jobs |
| `media` | `/data/storage` (videos, thumbnails, media library) and `/data/work` (temporary renders) |
| `piper-voices` | Installed Piper voices |
| `caddy-data`, `caddy-config` | TLS certificates (HTTPS profile) |

`docker compose down` keeps the volumes. **`docker compose down -v` deletes all data.** Back up PostgreSQL (`docker compose exec postgres pg_dump -U studio studio > backup.sql`) together with `ENCRYPTION_KEY`.

### HTTPS

Option 1, built-in Caddy (needs a DNS name pointing at the host and ports 80/443 free):

```bash
# in .env
DOMAIN=studio.example.com
PUBLIC_URL=https://studio.example.com
WEB_BIND=127.0.0.1          # optional: expose nginx only to Caddy/localhost
docker compose --profile https up -d --build
```

Option 2, your own TLS proxy or load balancer in front of `web:80` (port `WEB_PORT`, default 8080). Set `PUBLIC_URL` to the public HTTPS origin. `TRUST_PROXY=true` is already set; nginx forwards the outer `X-Forwarded-Proto`.

### Configuration that compose controls

Compose overrides these `.env` values so containers find each other and use the image paths: `DATABASE_URL`, `REDIS_URL`, `QUEUE_DRIVER=bullmq`, `NODE_ENV=production`, `TRUST_PROXY=true`, storage/work/FFmpeg/font/Piper paths. You set:

| Variable (in `.env`) | Default | Purpose |
| --- | --- | --- |
| `AUTH_SECRET`, `ENCRYPTION_KEY` | – (required) | Session signing and credential encryption. Placeholder values are rejected in production. |
| `POSTGRES_PASSWORD` | `studio` | Database password. **Set a random value.** |
| `PUBLIC_URL` | `http://localhost:8080` | Public origin. Becomes `API_URL` and (unless `PUBLIC_FRONTEND_URL` is set) `FRONTEND_URL`. |
| `PUBLIC_FRONTEND_URL` | – | Only for topology B: the frontend URL including its path, e.g. `https://corvusre-dheeraj.github.io/YT-Video-Gen`. |
| `DEMO_MODE` | `true` | Initial mode of a **new** database only. Afterwards the mode lives in the database (*Settings → General*). |
| `COOKIE_SAMESITE` | `strict` | `strict` (A), `lax` (sibling subdomains), `none` (B; requires HTTPS). |
| `CORS_ORIGINS` | – | Extra allowed browser origins, comma-separated, no paths. |
| `WEB_PORT`, `WEB_BIND` | `8080`, `0.0.0.0` | Published nginx port and bind address. |
| `DOMAIN` | – | HTTPS profile host name. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | – | YouTube OAuth (Web application client). |
| `WIKIMEDIA_CONTACT` | – | Required for Wikimedia Commons in real mode. |
| `API_IMAGE`, `WEB_IMAGE` | local build | Use published images, e.g. `ghcr.io/corvusre-dheeraj/yt-video-gen-api:latest`, then `docker compose pull && docker compose up -d`. |

Safe defaults for a new deployment: demo mode, no provider keys, the seeded example workflows are **drafts**, and nothing is scheduled until an editor activates an automation ("Save as automation" always saves paused).

### Prebuilt images (GHCR)

`.github/workflows/docker.yml` builds both images on every pull request and push, starts the full stack with `docker compose` in demo mode with throwaway secrets, and smoke-tests it: SPA and deep links, health (database, Redis, worker heartbeat), admin bootstrap and session cookie, FFmpeg and storage, example workflows inactive, real Piper synthesis inside the container, and a restart that keeps data. On `main` (and `v*` tags) it pushes the tested images:

- `ghcr.io/corvusre-dheeraj/yt-video-gen-api:latest` / `:sha-<commit>`
- `ghcr.io/corvusre-dheeraj/yt-video-gen-web:latest` / `:sha-<commit>`

Check (and if needed change) each package's visibility under the organisation's *Packages* tab after the first push. Organisation package settings may also need to allow the repository to publish.

## B. GitHub Pages frontend + hosted API

The static UI is built by `.github/workflows/pages.yml` with `VITE_BASE_PATH=/<repo>/` (asset URLs and router basename), `404.html` (SPA deep links) and `.nojekyll`, and deployed with `actions/deploy-pages`. **One-time owner setup (repository admin):**

1. *Settings → Pages → Build and deployment → Source:* **GitHub Actions**. While the source is "Deploy from a branch", Pages renders `README.md` instead of the app.
2. Host the backend (topology A on a server, with HTTPS) and note its origin, e.g. `https://api.example.com`.
3. *Settings → Secrets and variables → Actions → Variables:* add `API_BASE_URL` = that origin (no trailing slash, no `/api`). Without it the Pages build shows *Backend not configured* on the login page and makes no API requests.
4. Re-run the *Pages* workflow (*Actions → Pages → Run workflow*).

Backend `.env` for topology B:

```bash
PUBLIC_URL=https://api.example.com
PUBLIC_FRONTEND_URL=https://corvusre-dheeraj.github.io/YT-Video-Gen
COOKIE_SAMESITE=none
```

The API then allows CORS with credentials for `https://corvusre-dheeraj.github.io`, accepts its `Origin` in the CSRF check, issues `SameSite=None; Secure; HttpOnly` cookies, and serves media with `Cross-Origin-Resource-Policy: cross-origin`. After YouTube OAuth, Google returns to `https://api.example.com/api/integrations/youtube/callback`, which redirects to `https://corvusre-dheeraj.github.io/YT-Video-Gen/integrations`. Register that callback URL in Google Cloud Console.

**Browser caveat:** the Pages site and the API are different sites, so the session cookie is a third-party cookie. Safari, Firefox in strict mode, and browsers with third-party cookies blocked will not keep the session. For a dependable production setup use topology A, or put the frontend and API on one domain you control.

## Production checklist

- [ ] Random `AUTH_SECRET`, `ENCRYPTION_KEY`, `POSTGRES_PASSWORD`; stored in a secret manager. **Back up `ENCRYPTION_KEY`.**
- [ ] HTTPS only (`--profile https` or your proxy). Cookies are `Secure` in production.
- [ ] `ALLOW_REGISTRATION=false`. Admins create users in Settings; roles: admin, editor, viewer.
- [ ] Database backups (for example a daily `pg_dump`) and a tested restore.
- [ ] Google Cloud: YouTube Data API v3 enabled, OAuth consent screen, redirect URI `{API_URL}/api/integrations/youtube/callback`. Unverified projects upload only private videos.
- [ ] Enter pricing and budgets before switching to real mode. Start with private uploads.
- [ ] Monitor `/api/system/health` (database, Redis, worker heartbeat) and `docker compose logs`.
- [ ] Never run `prisma migrate reset` against production.

## Scaling notes

- API processes are stateless. Events fan out through Redis pub/sub.
- Workers can be scaled (`docker compose up -d --scale worker=3`) or split per queue with `WORKER_QUEUES=render`. BullMQ job ids and the DB idempotency keys prevent double execution.
- Scheduled runs are BullMQ repeatable jobs, so only one fires per slot regardless of the worker count.
- Use S3-compatible storage when the API and workers run on different hosts.
