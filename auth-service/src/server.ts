import dotenv from 'dotenv';
import path from 'path';
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config();
// Reload trigger: admin 2FA bypass and totp_secret cleanup

import app from './app';
import { connectDB, getDb } from './config/db';
import { setupLifecycle } from './utils/lifecycle';
import { startEmailOutboxPoller } from './services/emailOutboxService';
import { startOtpRetentionSweeper } from './services/otpAuditService';
import { validateEnv } from '@bharatclap/shared';

// Fail fast on an invalid environment: an unknown NODE_ENV, a container that
// does not state one, or a missing production secret must abort the boot
// instead of silently running with development behaviour.
validateEnv({ serviceName: 'auth-service' });

connectDB();

const PORT = Number(process.env.PORT) || 5001;

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[AUTH-SERVICE] 🚀 Auth Service listening on Port ${PORT}`);
});

// Durable producer-side email outbox: retries delivery to notification-service
// so a transactional email (e.g. password-change confirmation) is not lost when
// that service is briefly unreachable. Its interval is closed on shutdown.
const emailOutboxTimer = startEmailOutboxPoller();

// OTP audit-log retention sweeper: bounds how long auth.otp_challenges rows live
// (OTP_LOG_RETENTION_DAYS). Its interval is closed on shutdown.
const otpRetentionTimer = startOtpRetentionSweeper();

setupLifecycle({
  serviceName: 'AUTH-SERVICE',
  port: PORT,
  server,
  pgPool: getDb(),
  intervals: [emailOutboxTimer, otpRetentionTimer],
});
