# Deployment

> Deploying to a paid cloud service is a decision for the project owner. Nothing in this repository deploys automatically.

## Docker Compose (single host)

```bash
cp .env.example .env
# Required: AUTH_SECRET (random, ≥32 chars) and ENCRYPTION_KEY (32 bytes base64):
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
# Optional: PUBLIC_URL=https://studio.example.com  POSTGRES_PASSWORD=...  WEB_PORT=8080
docker compose up -d --build
```

| Service | Image | Notes |
| --- | --- | --- |
| postgres | postgres:17-alpine | `pgdata` volume, healthcheck |
| redis | redis:7-alpine | AOF and `noeviction` (BullMQ requirement) |
| api | docker/api.Dockerfile | Runs `prisma migrate deploy`, then the server, as a non-root user under tini |
| worker | same image | `node apps/api/dist/worker.js`, with system FFmpeg and DejaVu fonts |
| web | docker/web.Dockerfile | nginx serves the SPA and proxies `/api` (SSE buffering off, 300 MB uploads) |

Put a TLS-terminating reverse proxy in front of `web`, for example Caddy, Traefik or a cloud load balancer. Set `PUBLIC_URL` to the HTTPS origin; it feeds `FRONTEND_URL` and `API_URL`. The OAuth redirect URI becomes `PUBLIC_URL/api/integrations/youtube/callback`.

**Not yet verified:** the images and compose file were written without a local Docker engine. Run `docker compose build` and a demo execution before relying on them.

## Production checklist

- [ ] `NODE_ENV=production`, `QUEUE_DRIVER=bullmq` (env validation enforces both, and rejects placeholder secrets).
- [ ] Random `AUTH_SECRET` and `ENCRYPTION_KEY`, stored in a secret manager. **Back up `ENCRYPTION_KEY`**; without it, stored credentials are lost.
- [ ] HTTPS only. Cookies become `Secure` automatically in production. Set `TRUST_PROXY=true` behind a proxy.
- [ ] `ALLOW_REGISTRATION=false`. Admins create users in Settings.
- [ ] Database backups (for example `pg_dump` daily) and a tested restore.
- [ ] Use S3-compatible storage if API and workers run on different hosts.
- [ ] Size the workers: rendering is CPU-bound. `RENDER_CONCURRENCY=1` per core pair is a sensible start, and a dedicated `WORKER_QUEUES=render` worker is an option.
- [ ] Enter pricing and budgets in Settings before switching to real mode. Start with private uploads.
- [ ] Monitor `/api/system/health` and the worker logs (JSON, from pino).

## Scaling notes

- API processes are stateless. Events fan out through Redis pub/sub.
- Workers can be scaled per queue. BullMQ job ids and the DB idempotency keys prevent double execution.
- Scheduled runs are BullMQ repeatable jobs, so only one fires per slot regardless of the worker count.
