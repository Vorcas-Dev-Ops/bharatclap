import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

// #8: Rate-limit admin money-moving endpoints.
// A compromised admin session could otherwise fire hundreds of rapid calls to
// drain funds (payout release, wallet adjustments, manual adjustments,
// settlement release-payout). Keyed by the authenticated admin's user id (the
// `protect` middleware populates req.user before this runs) so the limit
// follows the operator, not the shared proxy IP; falls back to IP only when no
// user id is present. 10 requests / minute.
export const adminFinanceLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 10000 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => String(
    req.user?.id || req.user?._id || req.user?.userId || ipKeyGenerator(req.ip ?? 'unknown')
  ),
  validate: false,
  message: 'Too many admin financial requests, please try again after a minute'
});

export default adminFinanceLimiter;
