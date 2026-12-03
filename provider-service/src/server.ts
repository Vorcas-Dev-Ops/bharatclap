import http from "http";
import dotenv from "dotenv";
import app from "./app";
import { connectDB, getDb } from "./config/db";
import { initSocket } from "./services/socketService";
import { startDailyReconciliation } from "./utils/reconciliation";
import { startSettlementCron } from "./utils/settlementCron";
import { startLocationCleanupCron } from "./utils/locationCleanupCron";
import { runSubscriptionCronJob } from "./utils/subscriptionCron";
import { startReassignmentCron } from "./utils/reassignmentCron";
import { setupLifecycle } from "./utils/lifecycle";
import { startSettlementReconciliation } from "./utils/settlementReconciliation";
import { startCompensationWorker } from "./utils/compensationWorker";
import { startClawbackRetryWorker } from "./utils/clawbackRetryWorker";
import { startReconciliationWorker } from "./services/reconciliationWorker";
import { startHashChainVerificationCron } from "./utils/hashChainVerification";
import { startOrderCleanupCron } from "./utils/orderCleanupCron";
import { startBankVerificationRecheck } from "./utils/bankVerificationRecheck";
import { startReferralRewardConsumer } from "./services/providerReferralService";
import { validateEnv } from '@bharatclap/shared';

dotenv.config();

// Fail fast on an invalid environment: an unknown NODE_ENV, a container that
// does not state one, or a missing production secret must abort the boot
// instead of silently running with development behaviour.
// provider-service is the only service that encrypts data (the provider bank
// account), so the encryption key is a production requirement here.
validateEnv({
  serviceName: 'provider-service',
  productionRequiredVars: ['ENCRYPTION_KEY'],
});

const PORT = Number(process.env.PORT) || 5003;
const server = http.createServer(app);
const io = initSocket(server);

import { backfillProviderCodesBatch } from "./utils/providerIdGenerator";
import { expirePackages, releaseExpiredReservations } from "./services/leadService";

const startServer = async () => {
  await connectDB();

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[PROVIDER-SERVICE] 🚀 Provider Service listening on Port ${PORT}`);

    // Defer non-critical background jobs outside HTTP startup path
    setImmediate(() => {
      startDailyReconciliation();
      startSettlementCron();
      startLocationCleanupCron();
      runSubscriptionCronJob();
      startReassignmentCron();
      startCompensationWorker();
      startClawbackRetryWorker();
      startReconciliationWorker();
      
      setInterval(expirePackages, 60 * 60 * 1000);
      setInterval(releaseExpiredReservations, 60 * 1000);

      startSettlementReconciliation();
      startHashChainVerificationCron();
      startOrderCleanupCron();
      startBankVerificationRecheck();
      startReferralRewardConsumer();
    });
  });
};

startServer();

setupLifecycle({
  serviceName: 'PROVIDER-SERVICE',
  port: PORT,
  server,
  pgPool: getDb(),
  socketIO: io,
});
