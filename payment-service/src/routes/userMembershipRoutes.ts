import express from 'express';
import { getActiveUserMembership, getUserMembershipsByPlan, getUserMembershipsStats, purchaseMembership, renewMembership, checkMembershipExpirations } from '../controllers/userMembershipController';
import { internalAuth } from '@bharatclap/shared';

const router = express.Router();

// Membership entitlements are a PAID benefit. This file used to be mounted
// with NO guard at all, and payment-service's port is published by
// docker-compose, so anyone who could reach it could grant themselves (or
// anybody else) a membership with `POST /purchase`, extend it with
// `POST /renew`, or read every membership on the platform.
//
// The only callers are services: booking-service reads the active membership
// and catalog-service aggregates the plans. They authenticate with
// `x-internal-service-key`, the same credential the other internal endpoints
// in the platform use.
router.get('/stats',                  internalAuth, getUserMembershipsStats);
router.get('/',                       internalAuth, getUserMembershipsByPlan);
router.get('/user/:userId/active',    internalAuth, getActiveUserMembership);

router.post('/purchase',              internalAuth, purchaseMembership);
router.post('/renew',                 internalAuth, renewMembership);
router.post('/check-expirations',     internalAuth, checkMembershipExpirations);

export default router;