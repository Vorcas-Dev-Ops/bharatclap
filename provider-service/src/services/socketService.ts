import Redis from 'ioredis';
import { createAdapter } from '@socket.io/redis-adapter';
import { Server, Socket } from 'socket.io';
import { ProviderRepository } from '../repositories/providerRepository';
import {
  authenticateSocketToken,
  bookingIdFromRoom,
  canAccessAdminTracking,
  canAccessBookingRoom,
  type SocketBookingQuery,
} from './socketAuthorization';
import { getDb } from '../config/db';
import { LOCATION_CONFIG } from '../config/locationConfig';
import { registerLocationHandler, clearSocketState } from './locationGateway';

let io: Server;

const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
let redisPubClient: Redis | null = null;
let redisSubClient: Redis | null = null;
let redisClient: Redis | null = null;
let isRedisAvailable = false;

try {
  redisClient = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    retryStrategy(times) {
      // Returning null permanently stops ioredis from reconnecting. Keep
      // retrying with a capped, growing delay so a transient Redis outage
      // does not permanently disable the Redis-backed features.
      return Math.min(times * 100, 2000);
    }
  });

  redisClient.on('connect', () => {
    console.log('🚀 [SOCKET SERVER] Redis connected');
    isRedisAvailable = true;
  });

  redisClient.on('error', (err) => {
    console.warn('⚠️ [SOCKET SERVER] Redis error:', err.message);
    isRedisAvailable = false;
  });

  redisPubClient = new Redis(redisUrl, { maxRetriesPerRequest: null, enableOfflineQueue: true });
  redisSubClient = redisPubClient.duplicate();

  redisPubClient.on('error', (err) => console.warn('⚠️ Redis Pub Client error:', err.message));
  redisSubClient.on('error', (err) => console.warn('⚠️ Redis Sub Client error:', err.message));

  const attachAdapterIfReady = () => {
    if (redisPubClient?.status === 'ready' && redisSubClient?.status === 'ready' && io) {
      try {
        io.adapter(createAdapter(redisPubClient, redisSubClient));
        console.log('🚀 [SOCKET SERVER] Redis Adapter configured for Socket.io scaling');
      } catch (err: any) {
        console.warn('⚠️ Failed configuring Socket.io Redis adapter:', err?.message || err);
      }
    }
  };

  redisPubClient.on('ready', attachAdapterIfReady);
  redisSubClient.on('ready', attachAdapterIfReady);
} catch (error: any) {
  console.warn('⚠️ Failed to initialize Redis:', error.message);
}

export interface SocketUser {
  _id: string;
  role: string;
  admin_role?: string;
  name?: string;
}

export const initSocket = (server: any) => {
  io = new Server(server, {
    cors: {
      origin: process.env.CORS_ORIGINS?.split(',') || ['http://localhost:3000'],
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });

  if (redisPubClient?.status === 'ready' && redisSubClient?.status === 'ready') {
    try {
      io.adapter(createAdapter(redisPubClient, redisSubClient));
      console.log('🚀 [SOCKET SERVER] Redis Adapter configured for Socket.io scaling');
    } catch {}
  }

  // 1. Every private socket connection requires a verified HS256 identity.
  io.use((socket: Socket, next) => {
    const authorization = socket.handshake.headers?.authorization;
    const token =
      socket.handshake.auth?.token ||
      socket.handshake.query?.token ||
      (typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : undefined);

    try {
      (socket as any).user = authenticateSocketToken(token, process.env.JWT_SECRET) as SocketUser;
      next();
    } catch {
      next(new Error('Authentication required'));
    }
  });

  io.on('connection', (socket: Socket) => {
    const user: SocketUser | undefined = (socket as any).user;
    console.log(`📡 Socket connected: ${socket.id} (User: ${user?._id}, Role: ${user?.role})`);

    if (user?._id) {
      socket.join(user._id);
    }

    // Audience rooms used by platform broadcasts (notification-service ->
    // POST /api/internal/emit-broadcast). They are joined from the verified JWT
    // only, never from client-supplied input.
    if (user?._id) {
      const isProvider = user.role === 'provider';
      socket.join(isProvider ? 'providers' : 'customers');
      socket.join('all');
    }

    // 2. Room Join Authorization Rules
    socket.on('join_room', async (data: { room?: unknown; booking_id?: string }) => {
      const room = typeof data?.room === 'string' ? data.room : '';

      if (!room) return;

      // Rule: admin:tracking → an operational admin principal whose signed
      // sub-role can update bookings. Support/finance roles do not receive the
      // fleet-wide live location stream.
      if (room === 'admin:tracking') {
        if (canAccessAdminTracking(user)) {
          socket.join('admin:tracking');
          socket.emit('room_joined', { room, success: true });
          console.log(`🔒 Admin ${user?._id} joined room admin:tracking`);
        } else {
          socket.emit('error', {
            code: 'UNAUTHORIZED_ROOM_ACCESS',
            message: 'Forbidden: Admin access required for admin:tracking room',
          });
        }
        return;
      }

      // Rule: booking:<booking_id> → the owner, assigned provider auth-user,
      // or an admin whose signed sub-role permits booking support. Membership
      // is resolved from PostgreSQL; a client can never nominate another room.
      const bookingId = bookingIdFromRoom(room);
      if (bookingId) {
        let allowed = false;
        try {
          allowed = await canAccessBookingRoom(
            user,
            bookingId,
            getDb() as unknown as SocketBookingQuery
          );
        } catch (err: any) {
          console.error(`⚠️ [SOCKET AUTH] Booking room lookup failed for ${bookingId}:`, err.message);
          socket.emit('error', {
            code: 'ROOM_ACCESS_CHECK_FAILED',
            message: 'Room access could not be verified',
          });
          return;
        }

        if (!allowed) {
          socket.emit('error', {
            code: 'UNAUTHORIZED_ROOM_ACCESS',
            message: 'Forbidden: You are not a participant in this booking',
          });
          return;
        }

        socket.join(room);
        socket.emit('room_joined', { room, success: true });
        console.log(`🔒 Socket ${socket.id} joined ${room}`);
        return;
      }

      socket.emit('error', {
        code: 'UNKNOWN_ROOM',
        message: 'Forbidden: Unsupported room',
      });
    });

    socket.on('leave_room', (data: { room: string }) => {
      if (data?.room) {
        socket.leave(data.room);
      }
    });

    // ── Provider location gateway (updateLocation handler) ──────────────
    // Registers the socket for GPS updates with rate limiting, sequence
    // ordering, and history throttling. Only for provider-role sockets.
    if (user?.role === 'provider' && user._id) {
      registerLocationHandler(socket, user);
    }

    // 3. Provider Socket Disconnect & Grace Timeout
    socket.on('disconnect', async () => {
      console.log(`📡 Client disconnected: ${socket.id}`);
      clearSocketState(socket.id);
      if (user?.role === 'provider' && user._id) {
        // Set offline grace timer
        setTimeout(async () => {
          try {
            const provider = await ProviderRepository.findByUserId(user._id);
            // Never take a busy (on-job) provider offline on disconnect —
            // only the availability API may do that.
            if (provider && provider.availability_status !== 'offline' && !provider.is_busy) {
              const now = new Date();
              await getDb().query(
                `UPDATE provider.providers
                 SET availability_status = 'offline', is_online = FALSE, last_active_at = $1, updated_at = NOW()
                 WHERE id = $2`,
                [now, provider.id]
              );

              emitProviderOffline(provider.id, now, 'disconnected');
            }
          } catch (err: any) {
            console.error('Error handling provider disconnect offline cleanup:', err.message);
          }
        }, LOCATION_CONFIG.LOCATION_OFFLINE_TIMEOUT_SECONDS * 1000);
      }
    });
  });

  return io;
};

export const getIO = () => {
  if (!io) {
    throw new Error('Socket.io not initialized!');
  }
  return io;
};

/**
 * Delta Event: Broadcast provider location update
 *
 * The consumer is the admin live-tracking map
 * (`frontend/components/admin/live-tracking/LiveTrackingClient.tsx`), which
 * listens on the `admin:tracking` room. The authoritative state is the
 * database (`provider.providers.live_location`); this is only the delta.
 */
export const emitProviderLocationChanged = (data: {
  provider_id: string;
  name: string;
  phone?: string;
  coordinates: [number, number]; // [lng, lat]
  heading?: number;
  speed?: number;
  accuracy?: number;
  currentStatus: 'idle' | 'on_job' | 'offline';
  lastUpdatedAt: Date | string;
  booking_id?: string;
}) => {
  if (!io) return;

  // 1. Broadcast delta to Admin Tracking Room
  io.to('admin:tracking').emit('provider_location_changed', data);

  // 2. Broadcast ONLY to targeted Customer Booking Room if assigned
  if (data.booking_id) {
    io.to(`booking:${data.booking_id}`).emit('provider_location_changed', data);
  }
};

/**
 * Delta Event: Broadcast provider offline transition & evict map marker
 */
export const emitProviderOffline = (
  provider_id: string,
  lastSeenAt: Date | string,
  offlineReason: string,
  booking_id?: string
) => {
  if (!io) return;

  const payload = {
    provider_id,
    lastSeenAt: lastSeenAt instanceof Date ? lastSeenAt.toISOString() : lastSeenAt,
    offlineReason,
  };

  io.to('admin:tracking').emit('provider_offline', payload);

  if (booking_id) {
    io.to(`booking:${booking_id}`).emit('provider_offline', payload);
  }
};

/**
 * Delta Event: a busy (on-job) provider can no longer be located.
 *
 * This is NOT an offline transition — the provider stays online, stays busy and
 * KEEPS the job. The marker is not evicted. The admin map marks the partner
 * Stale so an operator can decide what to do, and an alert is raised.
 *
 * `reason` distinguishes the two failures:
 *   silent — no position AND no heartbeat; the app is gone.
 *   no_gps — no position, but the app is alive and heartbeating with
 *            `gps: weak | off`; the device cannot see satellites.
 *
 * `recovered: true` clears the marker on the admin map and carries no reason.
 */
export const emitProviderTrackingStale = (data: {
  provider_id: string;
  reason?: 'silent' | 'no_gps';
  recovered?: boolean;
  staleSince?: Date | string | null;
  lastLocationAt?: Date | string | null;
  lastActiveAt?: Date | string | null;
  booking_id?: string;
}) => {
  if (!io) return;

  const iso = (v: Date | string | null | undefined) =>
    v instanceof Date ? v.toISOString() : (v ?? null);

  const payload = {
    provider_id: data.provider_id,
    reason: data.reason ?? null,
    recovered: data.recovered === true,
    staleSince: iso(data.staleSince),
    lastLocationAt: iso(data.lastLocationAt),
    lastActiveAt: iso(data.lastActiveAt),
    booking_id: data.booking_id,
  };

  const event = payload.recovered ? 'provider_tracking_recovered' : 'provider_tracking_stale';

  io.to('admin:tracking').emit(event, payload);

  if (data.booking_id) {
    io.to(`booking:${data.booking_id}`).emit(event, payload);
  }
};

/**
 * Delta Event: Clean up booking tracking room on job finish/cancel
 */
export const emitTrackingEnded = (booking_id: string) => {
  if (!io) return;

  const roomName = `booking:${booking_id}`;
  io.to(roomName).emit('tracking_ended', { booking_id });
  // Remove all sockets from room
  io.in(roomName).socketsLeave(roomName);
};

export const emitToUser = (userId: string, event: string, data: any) => {
  if (io) {
    io.to(userId.toString()).emit(event, data);
  }
};

/**
 * Broadcasts to an audience room ('customers' | 'providers' | 'all').
 * Returns the number of sockets the event was sent to so the caller can report
 * whether realtime delivery actually reached anyone.
 */
export const emitBroadcast = (
  channel: 'customers' | 'providers' | 'all',
  event: string,
  data: any
): number => {
  if (!io) return 0;
  const room = channel === 'all' ? 'all' : channel;
  const size = io.sockets.adapter.rooms.get(room)?.size || 0;
  io.to(room).emit(event, data);
  return size;
};

export const isRedisHealthy = (): boolean => {
  return isRedisAvailable && redisClient !== null && (redisClient.status === 'ready' || redisClient.status === 'connect');
};

export { redisClient, isRedisAvailable };
