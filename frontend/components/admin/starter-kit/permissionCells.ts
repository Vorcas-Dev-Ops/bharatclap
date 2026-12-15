/**
 * The Starter Kit write surfaces and the permission cell each one is guarded
 * by on the server.
 *
 * Each name below is the cell the OWN endpoint is guarded by in
 * provider-service, so a button is either offered to an admin who may use it
 * or hidden from one who may not:
 *
 *   providers:view   → GET  /providers/admin/kit-collection/*
 *                      GET  /providers/kit-*, GET /waivers, GET /kit-orders
 *   providers:update → PUT/POST /starter-kits
 *                      PUT  /providers/kit-pickups/:id/fulfillment
 *                      PUT  /providers/admin/kit-collection/settings
 *                      POST /providers/admin/kit-collection/confirm
 *                      POST /waivers, PUT /kit-orders/:id
 *   payouts:update   → POST /providers/admin/settlements/:id/action
 *
 * This module holds FACTS only — no React — so the test suite can read the
 * cells without a renderer, and so the hook that consumes them has a single
 * source of truth.
 *
 * Hiding a control is a CONVENIENCE. The API refuses the same request whatever
 * the browser rendered, so a role that reaches a control by other means still
 * meets the guard on the server.
 */
export const STARTER_KIT_PERMISSIONS = {
  /** providers:view — reading the Starter Kit screens (the menu gate). */
  view: 'providers:view',
  /** providers:update — every Starter Kit write except the settlement actions. */
  manage: 'providers:update',
  /** payouts:update — approving, holding or retrying a settlement. */
  settle: 'payouts:update',
} as const;

export type StarterKitPermission = (typeof STARTER_KIT_PERMISSIONS)[keyof typeof STARTER_KIT_PERMISSIONS];
