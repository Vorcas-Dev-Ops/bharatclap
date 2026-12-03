import http from 'http';
import dotenv from 'dotenv';
import app from './app';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { setupLifecycle } from './utils/lifecycle';
import { validateEnv } from '@bharatclap/shared';

dotenv.config();

// Fail fast on an invalid environment: an unknown NODE_ENV, a container that
// does not state one, or a missing production secret must abort the boot
// instead of silently running with development behaviour.
validateEnv({ serviceName: 'api-gateway' });

const PORT = Number(process.env.PORT) || 5000;
const PROVIDER_SERVICE = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';

const server = http.createServer(app);

// http-proxy-middleware registers one 'close' listener per proxy instance so
// it can shut its proxy server down with the HTTP server. There is one proxy
// per route in the gateway's route table, which is more than Node's default
// limit of 10 listeners, so the limit is raised to cover the table. The
// listener count is bounded by the number of routes -- it does not grow with
// traffic.
server.setMaxListeners(64);

const wsProxy = createProxyMiddleware({
  pathFilter: (path: string) => path.startsWith('/socket.io'),
  target: PROVIDER_SERVICE,
  ws: true,
  changeOrigin: true
});

app.use(wsProxy);

server.on('upgrade', (req, socket, head) => {
  if (req.url && req.url.startsWith('/socket.io')) {
    wsProxy.upgrade!(req, socket as any, head);
  }
});

setupLifecycle({
  serviceName: 'API-GATEWAY',
  port: PORT,
  server,
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[API-GATEWAY] 🚀 Listening on Port ${PORT}`);
  console.log(`[API-GATEWAY] 🔗 Routing WebSocket/Socket.io to Provider Service at ${PROVIDER_SERVICE}`);
});
