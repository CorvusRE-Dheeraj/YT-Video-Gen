# API + worker image (same image, different command).
# Build context: repository root.  docker build -f docker/api.Dockerfile .
#
# Contains FFmpeg/FFprobe, a TrueType font, Python with Piper TTS (pinned) and the default
# public-domain voice, so voiceovers work without any API key.

FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/node-registry/package.json packages/node-registry/
COPY packages/workflow-engine/package.json packages/workflow-engine/
COPY packages/provider-adapters/package.json packages/provider-adapters/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
# (ffmpeg-static downloads a binary here; the runtime image uses the system FFmpeg via FFMPEG_PATH.)
RUN npm ci
COPY tsconfig.base.json ./
COPY prisma ./prisma
COPY packages ./packages
COPY apps/api ./apps/api
RUN npx prisma generate && npm run build -w @studio/api

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core openssl ca-certificates tini python3 python3-venv \
  && rm -rf /var/lib/apt/lists/*
# Piper TTS (free, local voiceover) in its own virtualenv at PIPER_HOME/venv, plus the default public-domain voice.
# 1.8.0 is the version verified with this project (docs/piper-tts-setup.md). More voices: --build-arg PIPER_VOICES="a b".
ARG PIPER_VERSION=1.8.0
ARG PIPER_VOICES=en_US-ljspeech-medium
COPY docker/fetch-piper-voices.py /tmp/fetch-piper-voices.py
RUN python3 -m venv /opt/piper/venv \
  && /opt/piper/venv/bin/pip install --no-cache-dir "piper-tts==${PIPER_VERSION}" \
  && /opt/piper/venv/bin/python -c "import piper; print('piper import ok')" \
  && /opt/piper/venv/bin/python -I /tmp/fetch-piper-voices.py /opt/piper/models ${PIPER_VOICES} \
  && rm /tmp/fetch-piper-voices.py
ENV NODE_ENV=production \
  FFMPEG_PATH=/usr/bin/ffmpeg \
  FFPROBE_PATH=/usr/bin/ffprobe \
  FONT_FILE=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf \
  STORAGE_LOCAL_ROOT=/data/storage \
  WORK_DIR=/data/work \
  PIPER_HOME=/opt/piper \
  PORT=4000
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/dist ./apps/api/dist
# models/ is writable so admins can install more voices from the UI (persisted by the piper-voices volume in compose).
RUN mkdir -p /data/storage /data/work /opt/piper/temp && chown -R node:node /data /opt/piper/temp /opt/piper/models
USER node
EXPOSE 4000
ENTRYPOINT ["/usr/bin/tini", "--"]
# Applies pending migrations (prisma migrate deploy never resets data; concurrent runs wait on an advisory lock),
# then starts the API. The worker service overrides the command.
CMD ["sh", "-c", "node node_modules/prisma/build/index.js migrate deploy && node apps/api/dist/server.js"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/system/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
