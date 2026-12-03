import { io, Socket } from 'socket.io-client';

// socket.io is terminated by provider-service and only reachable through the
// api-gateway upgrade proxy (api-gateway/src/server.ts). Next.js rewrites do NOT
// carry websocket upgrades, so the socket origin is its own config value rather
// than something derived from NEXT_PUBLIC_API_URL ("/api" -> empty string -> the
// old code fell through to a loopback default in every environment, including
// production builds).
//
// Resolution order:
//   1. NEXT_PUBLIC_SOCKET_URL  -- set it to the gateway origin (dev: http://
//      127.0.0.1:5000, prod: https://<primary domain> when the edge proxies
//      /socket.io to the gateway).
//   2. the page origin, which is correct whenever the reverse proxy in front of
//      the app forwards /socket.io to the gateway.
// There is no loopback fallback: browser code must not encode a developer machine.
let warnedSameOrigin = false;

const resolveSocketUrl = (): string => {
  const configured = process.env.NEXT_PUBLIC_SOCKET_URL;
  if (configured) return configured.replace(/\/+$/, '');
  if (typeof window !== 'undefined') {
    if (process.env.NODE_ENV === 'production' && !warnedSameOrigin) {
      warnedSameOrigin = true;
      console.error(
        '[socket] NEXT_PUBLIC_SOCKET_URL is unset, connecting to the page origin',
        window.location.origin,
        '- this only works if that proxy forwards /socket.io to the API gateway.'
      );
    }
    return window.location.origin;
  }
  // Server-side render: never open a socket, and never bake a host into the bundle.
  return '';
};

let socket: Socket | null = null;

export const getSocket = () => {
  if (!socket) {
    socket = io(resolveSocketUrl() || undefined, {
      autoConnect: false,
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      transports: ['websocket', 'polling'],
    });
  }
  return socket;
};

export const connectSocket = (userId: string, role: 'user' | 'provider') => {
  const s = getSocket();

  const emitJoin = () => s.emit('join', { userId, role });

  if (!s.connected) {
    // Wait for the connection to open before joining the room
    s.once('connect', emitJoin);
    s.connect();
  } else {
    // Already connected — re-join the room immediately (e.g. after page navigation)
    emitJoin();
  }

  // Re-join room on every reconnect (server-side rooms are lost on disconnect)
  s.off('reconnect', emitJoin); // prevent duplicate listeners
  s.on('reconnect', emitJoin);

  return s;
};

export const disconnectSocket = () => {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
};
