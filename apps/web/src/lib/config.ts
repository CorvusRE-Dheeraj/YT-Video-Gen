/**
 * Deployment configuration, fixed at build time.
 *
 * - `VITE_BASE_PATH`: the path the app is served from, for example `/YT-Video-Gen/` on GitHub Pages.
 *   The default `/` is used for local development and the Docker/nginx image. Vite exposes it as
 *   `import.meta.env.BASE_URL`.
 * - `VITE_API_BASE_URL`: the HTTPS origin of a separately hosted API, for example `https://api.example.com`.
 *   Empty means same origin (the Vite dev proxy, or nginx in Docker), which is the most robust setup.
 * - `VITE_REQUIRE_API_URL=true`: set for static hosts that have no `/api` of their own (GitHub Pages).
 *   Without an API URL the UI then explains what is missing instead of failing silently.
 */

function clean(url: string | undefined): string {
  return (url ?? '').trim().replace(/\/+$/, '');
}

/** '' = same origin. */
export const API_BASE_URL = clean(import.meta.env.VITE_API_BASE_URL as string | undefined);

/** Prefix for API requests, for example `/api` or `https://api.example.com/api`. */
export const API_ROOT = `${API_BASE_URL}/api`;

/** True when the API is on another origin: cookies must then be sent with `credentials: 'include'`. */
export const CROSS_ORIGIN_API = API_BASE_URL !== '';

/** False on a static host built without an API URL. */
export const BACKEND_CONFIGURED = !(import.meta.env.VITE_REQUIRE_API_URL === 'true' && !API_BASE_URL);

/** React Router basename, without a trailing slash ('' at the root). */
export const ROUTER_BASENAME = import.meta.env.BASE_URL.replace(/\/+$/, '');

/**
 * Absolute URL for an API resource. Accepts `/api/...` paths (also the ones returned by the server,
 * such as Piper preview URLs) or paths relative to `/api`.
 */
export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const rest = path.startsWith('/api/') || path === '/api' ? path.slice(4) : path.startsWith('/') ? path : `/${path}`;
  return `${API_ROOT}${rest}`;
}

/** Browser URL for an in-app route, honouring the base path (for full-page navigations). */
export function appUrl(route: string): string {
  return `${ROUTER_BASENAME}${route.startsWith('/') ? route : `/${route}`}`;
}
