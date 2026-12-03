import express from 'express';
import { internalAuth } from '@bharatclap/shared';
import * as ctrl from '../controllers/internal.controller';

// Service-to-service surface: booking-service lifecycle hooks drive session
// open/cancel here. Never proxied by the gateway — reachable only on the
// internal network, authenticated with x-internal-service-key.
const router = express.Router();

router.post('/sessions', internalAuth, ctrl.openSession);
router.post('/sessions/cancel', internalAuth, ctrl.cancelSession);

export default router;
