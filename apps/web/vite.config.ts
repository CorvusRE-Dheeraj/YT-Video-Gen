import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const apiTarget = process.env.VITE_API_PROXY ?? 'http://localhost:4000';

/** '/' locally and in Docker; '/YT-Video-Gen/' for GitHub Pages project sites. Always with leading and trailing slash. */
function basePath(raw: string | undefined): string {
  const p = (raw ?? '/').trim().replace(/^\/*/, '/').replace(/\/*$/, '/');
  return p === '//' ? '/' : p;
}

export default defineConfig({
  base: basePath(process.env.VITE_BASE_PATH),
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // Same-origin API access keeps the session cookie SameSite=Strict + HTTP-only.
      '/api': { target: apiTarget, changeOrigin: false, ws: false },
    },
  },
  preview: {
    port: 4173,
    proxy: { '/api': { target: apiTarget } },
  },
  build: {
    sourcemap: true,
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom', 'react-router'],
          flow: ['@xyflow/react', '@dagrejs/dagre'],
          charts: ['recharts'],
        },
      },
    },
  },
});
