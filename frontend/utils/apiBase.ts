/**
 * The only place browser code learns how to reach the API.
 *
 * Production rule: the browser talks to the API gateway and nothing else -- never
 * a service port, never a developer machine. So there is deliberately no
 * "http://localhost:5000/api" fallback here. When NEXT_PUBLIC_API_URL is unset the
 * paths stay same-origin ("/api") and the proxy in front of the app (next.config
 * rewrites in dev, the edge/gateway route in production) resolves them.
 *
 * Two shapes are exported because existing call sites spell their paths two ways:
 *   `${API_BASE}/admin/dashboard/stats`   -- path already includes "/api"
 *   `${API_ROOT}/api/payments/...`        -- path spells out "/api/..." itself
 * Both derive from the one env var, so an absolute gateway URL
 * (NEXT_PUBLIC_API_URL=https://api.bharatclap.in/api) switches every call site at
 * once without reintroducing per-service URLs on the client.
 *
 * This module is import-free on purpose: it has to be safe in the server module
 * graph too. config/api.ts pulls in axios, utils/auth and services/socket, so
 * importing anything from it into a server component breaks the whole app.
 */
const configured = (process.env.NEXT_PUBLIC_API_URL || '/api').replace(/\/+$/, '');

/** Gateway API root, always ends with "/api". Use for paths like "/admin/...". */
export const API_BASE = configured.endsWith('/api') ? configured : `${configured}/api`;

/** Gateway origin, "" when same-origin. Use for paths that already start "/api/". */
export const API_ROOT = API_BASE.replace(/\/api$/, '');
