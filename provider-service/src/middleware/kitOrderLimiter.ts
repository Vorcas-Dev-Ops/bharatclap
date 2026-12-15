import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

/**
 * Rate limit the provider CHECKOUT.
 *
 * The checkout writes a provider order, so a scripted client could otherwise
 * flood the order table with rows it never intends to collect. It is keyed by
 * the authenticated provider's user id (`protect` populates `req.user` before
 * this runs) so the limit follows the partner rather than the shared proxy IP,
 * and falls back to the IP only when there is no session.
 *
 * 10 requests / minute per provider.
 */
export const kitOrderLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 10000 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => String(
    req.user?.id || req.user?._id || ipKeyGenerator(req.ip ?? 'unknown')
  ),
  validate: false,
  message: 'Too many order requests, please try again after a minute'
});

export default kitOrderLimiter;