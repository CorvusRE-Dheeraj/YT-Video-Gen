import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { allowedOrigins } from './config/env.js';
import type { AppContext } from './context.js';
import type { ExecutionRuntime } from './engine/runtime.js';
import { csrfProtection, requireAuth, sessionMiddleware } from './http/auth.js';
import { errorHandler, notFoundHandler } from './http/errors.js';
import { logger } from './lib/logger.js';
import { buildOpenApi } from './openapi.js';
import { authRouter } from './routes/auth.js';
import { credentialsRouter } from './routes/credentials.js';
import { dashboardRouter, healthRouter } from './routes/dashboard.js';
import { executionsRouter } from './routes/executions.js';
import { integrationsRouter } from './routes/integrations.js';
import { mediaRouter } from './routes/media.js';
import { mediaLibraryRouter } from './routes/media-library.js';
import { promptsRouter } from './routes/prompts.js';
import { settingsRouter, webhooksRouter } from './routes/settings.js';
import { videosRouter } from './routes/videos.js';
import { workflowsRouter } from './routes/workflows.js';

export function createApp(app: AppContext, runtime: ExecutionRuntime): Express {
  const server = express();
  server.disable('x-powered-by');
  if (app.env.TRUST_PROXY) server.set('trust proxy', 1);

  server.use((req, res, next) => {
    const incoming = req.get('x-request-id');
    req.requestId = incoming && /^[A-Za-z0-9-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    next();
  });
  server.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId,
      autoLogging: { ignore: (req) => req.url === '/api/system/health' || (req.url ?? '').includes('/events') },
      serializers: { req: (req: { method: string; url: string }) => ({ method: req.method, url: req.url }) },
    }),
  );
  server.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          // Swagger UI needs inline styles; scripts stay same-origin.
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'https://i.ytimg.com', 'https://yt3.ggpht.com'],
          mediaSrc: ["'self'", 'blob:'],
          connectSrc: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
      // A frontend on another site (COOKIE_SAMESITE=none, e.g. GitHub Pages) must be able to embed media from the API.
      crossOriginResourcePolicy: { policy: app.env.COOKIE_SAMESITE === 'none' ? 'cross-origin' : 'same-site' },
    }),
  );
  server.use(
    cors({
      origin: allowedOrigins(app.env),
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: ['Content-Type', 'X-Studio-CSRF', 'X-Request-Id', 'Idempotency-Key'],
    }),
  );
  server.use(express.json({ limit: '2mb' }));
  server.use(cookieParser());
  server.use(
    '/api',
    rateLimit({
      windowMs: 60_000,
      limit: app.env.NODE_ENV === 'test' ? 10_000 : 600,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      skip: (req) => req.path.endsWith('/events'),
      message: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
    }),
  );

  // Public endpoints
  server.use('/api/system', sessionMiddleware(app), healthRouter(app));
  server.use('/api/webhooks', webhooksRouter(app, runtime));
  const openapi = buildOpenApi(app.env.API_URL);
  server.get('/api/openapi.json', (_req, res) => res.json(openapi));
  server.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openapi, { customSiteTitle: 'AI Workflow Studio API' }));

  // Session + CSRF for everything else
  server.use('/api', sessionMiddleware(app));
  server.use('/api', csrfProtection(app, ['/integrations/youtube/callback']));
  server.use('/api/auth', authRouter(app));
  server.use('/api/integrations', integrationsRouter(app));
  server.use('/api', requireAuth);
  server.use('/api/workflows', workflowsRouter(app, runtime));
  server.use('/api/executions', executionsRouter(app, runtime));
  server.use('/api/prompts', promptsRouter(app));
  server.use('/api/credentials', credentialsRouter(app));
  server.use('/api/videos', videosRouter(app, runtime));
  server.use('/api/media', mediaRouter(app));
  server.use('/api/media-library', mediaLibraryRouter(app));
  server.use('/api', dashboardRouter(app));
  server.use('/api', settingsRouter(app));

  server.use('/api', notFoundHandler);
  server.use(errorHandler);
  return server;
}
