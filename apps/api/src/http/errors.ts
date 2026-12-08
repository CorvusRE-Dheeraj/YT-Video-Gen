import type { ErrorRequestHandler, RequestHandler } from 'express';
import { type ApiErrorBody, type ErrorKind, StudioError, redactString } from '@studio/shared';
import { ZodError } from 'zod';
import { logger } from '../lib/logger.js';
import { Prisma } from '../lib/prisma.js';

const STATUS: Record<ErrorKind, number> = {
  validation: 400,
  auth: 401,
  permission: 403,
  not_found: 404,
  conflict: 409,
  budget: 422,
  quota: 429,
  rate_limit: 429,
  uncertain: 409,
  cancelled: 409,
  network: 502,
  provider: 502,
  timeout: 504,
  internal: 500,
};

export const notFoundHandler: RequestHandler = (req, res) => {
  const body: ApiErrorBody = {
    error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.path} not found`, requestId: req.requestId },
  };
  res.status(404).json(body);
};

/**
 * Centralised error handler. Internal errors are logged with full detail but
 * clients only receive a generic message and the request id — never stack
 * traces, SQL or credentials.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  let status = 500;
  let body: ApiErrorBody;
  if (err instanceof ZodError) {
    status = 400;
    body = {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        requestId: req.requestId,
      },
    };
  } else if (err instanceof StudioError) {
    status = err.httpStatus && err.kind === 'validation' ? 400 : STATUS[err.kind];
    body = {
      error: {
        code: err.code,
        message: status >= 500 && err.kind === 'internal' ? 'Internal server error' : redactString(err.message),
        ...(err.details !== undefined && status < 500 ? { details: err.details } : {}),
        requestId: req.requestId,
      },
    };
  } else if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    status = 409;
    body = { error: { code: 'CONFLICT', message: 'A record with these values already exists', requestId: req.requestId } };
  } else if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
    status = 404;
    body = { error: { code: 'NOT_FOUND', message: 'Resource not found', requestId: req.requestId } };
  } else if ((err as { type?: string }).type === 'entity.too.large') {
    status = 413;
    body = { error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large', requestId: req.requestId } };
  } else if ((err as { type?: string }).type === 'entity.parse.failed') {
    status = 400;
    body = { error: { code: 'INVALID_JSON', message: 'Malformed JSON body', requestId: req.requestId } };
  } else if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
    status = 413;
    body = { error: { code: 'FILE_TOO_LARGE', message: 'Uploaded file is too large', requestId: req.requestId } };
  } else {
    body = { error: { code: 'INTERNAL', message: 'Internal server error', requestId: req.requestId } };
  }
  if (status >= 500) logger.error({ err, requestId: req.requestId, path: req.path }, 'request failed');
  else logger.debug({ code: body.error.code, path: req.path }, 'request rejected');
  if (!res.headersSent) res.status(status).json(body);
};
