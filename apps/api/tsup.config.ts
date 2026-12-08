import { defineConfig } from 'tsup';

// Bundles the API and worker entry points together with the internal
// @studio/* workspace packages (which ship TypeScript sources).
export default defineConfig({
  entry: { server: 'src/server.ts', worker: 'src/worker.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  splitting: true,
  noExternal: [/^@studio\//],
  banner: {
    // Some CommonJS dependencies inside bundled code expect require().
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
});
