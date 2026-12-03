import dotenv from 'dotenv';
import { connectDB } from './config/db';
import app from './app';
import { startRefundEventOutboxPoller } from './services/refundEventOutboxPoller';
import { startRefundProcessingPoller } from './services/refundProcessingPoller';
import { validateEnv } from '@bharatclap/shared';

dotenv.config();

// Fail fast on an invalid environment: an unknown NODE_ENV, a container that
// does not state one, or a missing production secret must abort the boot
// instead of silently running with development behaviour.
validateEnv({ serviceName: 'refund-service' });

const PORT = process.env.PORT || 5007;

connectDB()
  .then(() => {
    console.log('[REFUND-SERVICE] Connected to PostgreSQL');
    app.listen(PORT, () => {
      console.log(`[REFUND-SERVICE] Running on port ${PORT}`);
      startRefundEventOutboxPoller();
      startRefundProcessingPoller();
      console.log('[REFUND-SERVICE] Outbox + refund processing pollers started');
    });
  })
  .catch((err) => {
    console.error('[REFUND-SERVICE] Database connection error:', err);
    process.exit(1);
  });

