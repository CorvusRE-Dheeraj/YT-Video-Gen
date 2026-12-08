import { defineConfig } from 'vitest/config';

/**
 * Two projects:
 *  - unit: pure functions, no database or network.
 *  - integration: Express app + Supertest against a throwaway embedded PostgreSQL
 *    (started by tests/integration/global-setup.ts), inline queue, demo mode.
 * Neither project makes real provider calls or consumes paid API credits.
 */
export default defineConfig({
  test: {
    // The integration files share one database; unit files are fast either way.
    fileParallelism: false,
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          environment: 'node',
          globalSetup: ['tests/integration/global-setup.ts'],
          // One database shared by all files: run files sequentially.
          fileParallelism: false,
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
