import pino from 'pino';

/**
 * Structured logger. Known secret-bearing paths are redacted; free-text
 * messages from providers are additionally passed through redactString().
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      '*.password',
      '*.passwordHash',
      '*.apiKey',
      '*.accessToken',
      '*.refreshToken',
      '*.access_token',
      '*.refresh_token',
      '*.clientSecret',
      '*.encryptedData',
      '*.uploadSession',
      '*.secret',
    ],
    censor: '[REDACTED]',
  },
  ...(process.env.NODE_ENV === 'development' && process.env.LOG_PRETTY !== 'false'
    ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' } } }
    : {}),
});

export type Logger = typeof logger;
