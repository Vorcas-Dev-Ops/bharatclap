import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { RECURRING_FREQUENCIES } from '@bharatclap/shared';

export const validate = (schema: any) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await schema.parseAsync({
        body: req.body,
        query: req.query,
        params: req.params,
      });
      return next();
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({
          message: 'Validation error',
          errors: ((error as any).errors || []).map((err: any) => ({
            path: err.path.slice(1).join('.'),
            message: err.message,
          })),
        });
        return;
      }
      return next(error);
    }
  };
};

export const createBookingSchema = z.object({
  body: z.object({
    address: z.string().or(z.record(z.string(), z.any())),
    // COD is disabled for new bookings: no default, no 'cod' accepted unless
    // the ALLOW_COD_NEW_BOOKINGS rollback switch is on (service enforces too).
    payment_method: process.env.ALLOW_COD_NEW_BOOKINGS === 'true'
      ? z.enum(['online', 'cod'])
      : z.enum(['online']),
    coupon_code: z.string().optional(),
  }),
});

// Extend a Job: extra minutes bounded to a sane single-visit increment.
export const extendRequestSchema = z.object({
  body: z.object({
    extra_minutes: z.number().int().min(15).max(240),
  }),
});

// Request Additional Work: a service + quantity, optional preferred slot.
export const additionalWorkRequestSchema = z.object({
  body: z.object({
    subservice_id: z.string().min(1),
    quantity: z.number().int().min(1).optional().default(1),
    preferred_slot: z.string().optional(),
  }),
});

// Create / validate a recurring plan schedule.
export const recurringPlanSchema = z.object({
  body: z.object({
    subservice_id: z.string().min(1),
    address_id: z.string().min(1),
    frequency: z.enum(RECURRING_FREQUENCIES),
    days_of_week: z.array(z.number().int().min(0).max(6)).optional().nullable(),
    day_of_month: z.number().int().min(1).max(31).optional().nullable(),
    time_of_day: z.string().regex(/^\d{1,2}:\d{2}(:\d{2})?$/, 'time_of_day must be HH:MM or HH:MM:SS'),
    timezone: z.string().optional(),
    start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'start_date must be YYYY-MM-DD'),
    end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'end_date must be YYYY-MM-DD').optional().nullable(),
    total_occurrences: z.number().int().positive().optional().nullable(),
    payment_method: (process.env.ALLOW_COD_NEW_BOOKINGS === 'true'
      ? z.enum(['cod', 'online']).default('online')
      : z.enum(['online']).default('online')).optional(),
    max_authorized_price: z.number().nonnegative().optional().nullable(),
  }).refine(
    (b) => b.frequency !== 'weekly' || (Array.isArray(b.days_of_week) && b.days_of_week.length > 0),
    { message: 'weekly plans require a non-empty days_of_week array', path: ['days_of_week'] }
  ).refine(
    (b) => b.frequency !== 'monthly' || (b.day_of_month != null),
    { message: 'monthly plans require day_of_month', path: ['day_of_month'] }
  ),
});
