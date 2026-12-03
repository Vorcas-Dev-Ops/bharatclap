import { Pool } from 'pg';
import { getDb } from '../config/db';

export type SlotHoldStatus = 'HELD' | 'BOOKED' | 'RELEASED' | 'EXPIRED';

/**
 * PostgreSQL DATE arrives as a local-midnight Date, so toISOString() would
 * shift it by a day on any positive-offset server timezone (IST included).
 */
export const formatDateKey = (value: Date | string | null | undefined): string => {
  if (value == null) return '';
  if (typeof value === 'string') return value.slice(0, 10);
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return '';
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
};

export interface SlotHoldEntity {
  id: string;
  _id: string;
  booking_id: string;
  bookingId: string;
  provider_id: string;
  providerId: string;
  slot_date: string;
  slotDate: string;
  slot: string;
  status: SlotHoldStatus;
  expires_at: Date;
  expiresAt: Date;
  held_at: Date;
  finalized_at?: Date | null;
  released_at?: Date | null;
  release_reason?: string | null;
  releaseReason?: string | null;
  created_at: Date;
  updated_at: Date;
}

export const mapSlotHoldRow = (row: any): SlotHoldEntity => {
  if (!row) return null as any;
  const idStr = String(row.id);
  const bookingIdStr = String(row.booking_id);
  const providerIdStr = String(row.provider_id);
  const slotDateStr = formatDateKey(row.slot_date);

  return {
    id: idStr,
    _id: idStr,
    booking_id: bookingIdStr,
    bookingId: bookingIdStr,
    provider_id: providerIdStr,
    providerId: providerIdStr,
    slot_date: slotDateStr,
    slotDate: slotDateStr,
    slot: row.slot,
    status: row.status as SlotHoldStatus,
    expires_at: new Date(row.expires_at),
    expiresAt: new Date(row.expires_at),
    held_at: new Date(row.held_at || row.created_at || Date.now()),
    finalized_at: row.finalized_at ? new Date(row.finalized_at) : null,
    released_at: row.released_at ? new Date(row.released_at) : null,
    release_reason: row.release_reason || null,
    releaseReason: row.release_reason || null,
    created_at: new Date(row.created_at || Date.now()),
    updated_at: new Date(row.updated_at || Date.now()),
  };
};

export interface AcquireHoldInput {
  bookingId: string;
  providerId: string;
  slotDate: string;
  slot: string;
  ttlMinutes: number;
}

export type AcquireHoldResult =
  | { ok: true; hold: SlotHoldEntity; reused: boolean }
  | { ok: false; reason: 'SLOT_CONFLICT' | 'BOOKING_NOT_FOUND' };

/**
 * Reservation record for one booking's provider slot.
 *
 * Concurrency contract:
 *  - `uq_slot_hold_booking_live` allows a single HELD/BOOKED hold per booking.
 *  - `uq_slot_hold_provider_slot_live` allows a single HELD hold per
 *    partner + date + slot, so two bookings cannot reserve the same partner
 *    slot at the same time. The loser of that race gets 23505 → SLOT_CONFLICT.
 */
export class SlotHoldRepository {
  private static get pool(): Pool {
    return getDb();
  }

  /**
   * Atomically reserve a partner slot for a booking.
   *
   * Idempotent for a retry that presents the same booking + partner + slot.
   * A live hold owned by a different partner (booking reassigned) is released
   * first so the new partner can take the slot.
   */
  static async acquire(input: AcquireHoldInput): Promise<AcquireHoldResult> {
    const { bookingId, providerId, slotDate, slot, ttlMinutes } = input;

    const bookingRes = await this.pool.query(
      `SELECT id FROM booking.bookings
       WHERE (id = public.try_uuid($1) OR booking_id = $1 OR legacy_mongo_id = $1)
         AND deleted_at IS NULL
       LIMIT 1`,
      [bookingId]
    );
    const bookingUuid = bookingRes.rows[0]?.id;
    if (!bookingUuid) return { ok: false, reason: 'BOOKING_NOT_FOUND' };

    const providerRes = await this.pool.query(
      `SELECT id FROM auth.users
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       LIMIT 1`,
      [String(providerId)]
    );
    const providerUuid = providerRes.rows[0]?.id;
    if (!providerUuid) return { ok: false, reason: 'SLOT_CONFLICT' };

    const existingRes = await this.pool.query(
      `SELECT * FROM booking.slot_holds
       WHERE booking_id = $1 AND status IN ('HELD', 'BOOKED')
       LIMIT 1`,
      [bookingUuid]
    );
    const existing = existingRes.rows[0];

    if (existing) {
      const sameSlot =
        String(existing.provider_id) === String(providerUuid) &&
        String(existing.slot_date).slice(0, 10) === slotDate &&
        String(existing.slot) === slot;

      if (sameSlot && existing.status === 'HELD' && new Date(existing.expires_at) > new Date()) {
        return { ok: true, hold: mapSlotHoldRow(existing), reused: true };
      }
      if (sameSlot && existing.status === 'BOOKED') {
        return { ok: true, hold: mapSlotHoldRow(existing), reused: true };
      }

      // Different partner or slot: the previous reservation no longer applies.
      if (existing.status === 'HELD') {
        await this.pool.query(
          `UPDATE booking.slot_holds
           SET status = 'RELEASED', released_at = NOW(),
               release_reason = 'superseded', updated_at = NOW()
           WHERE id = $1 AND status = 'HELD'`,
          [existing.id]
        );
      } else {
        return { ok: false, reason: 'SLOT_CONFLICT' };
      }
    }

    try {
      const res = await this.pool.query(
        `INSERT INTO booking.slot_holds (
           booking_id, provider_id, slot_date, slot, status, expires_at
         ) VALUES (
           $1, $2, $3::date, $4, 'HELD', NOW() + ($5 || ' minutes')::interval
         )
         RETURNING *`,
        [bookingUuid, providerUuid, slotDate, slot, String(Math.max(1, ttlMinutes))]
      );
      return { ok: true, hold: mapSlotHoldRow(res.rows[0]), reused: false };
    } catch (err: any) {
      // 23505 = unique_violation. Either the partner slot is already HELD by a
      // competing booking, or another worker just wrote this booking's hold.
      if (err.code === '23505') {
        const retryRes = await this.pool.query(
          `SELECT * FROM booking.slot_holds
           WHERE booking_id = $1 AND status IN ('HELD', 'BOOKED')
           LIMIT 1`,
          [bookingUuid]
        );
        const hold = retryRes.rows[0];
        if (hold && String(hold.provider_id) === String(providerUuid) && String(hold.slot) === slot) {
          return { ok: true, hold: mapSlotHoldRow(hold), reused: true };
        }
        return { ok: false, reason: 'SLOT_CONFLICT' };
      }
      throw err;
    }
  }

  /**
   * Turn a live hold into a booked slot. Returns null when the hold already
   * expired — the caller must treat that as "payment window closed".
   */
  static async finalize(bookingId: string): Promise<SlotHoldEntity | null> {
    const res = await this.pool.query(
      `UPDATE booking.slot_holds sh
       SET status = 'BOOKED', finalized_at = NOW(), updated_at = NOW()
       WHERE sh.booking_id = (SELECT id FROM booking.bookings
                              WHERE (id = public.try_uuid($1) OR booking_id = $1 OR legacy_mongo_id = $1)
                                AND deleted_at IS NULL
                              LIMIT 1)
         AND sh.status = 'HELD'
         AND sh.expires_at > NOW()
       RETURNING sh.*`,
      [bookingId]
    );
    if (res.rows[0]) return mapSlotHoldRow(res.rows[0]);

    // Already booked (retry) — report the existing terminal hold.
    const doneRes = await this.pool.query(
      `SELECT sh.* FROM booking.slot_holds sh
       JOIN booking.bookings b ON b.id = sh.booking_id
       WHERE (b.id = public.try_uuid($1) OR b.booking_id = $1 OR b.legacy_mongo_id = $1)
         AND sh.status = 'BOOKED'
       LIMIT 1`,
      [bookingId]
    );
    return doneRes.rows[0] ? mapSlotHoldRow(doneRes.rows[0]) : null;
  }

  /** Release a live hold (cancel, unassign, payment failure). */
  static async release(bookingId: string, reason: string): Promise<SlotHoldEntity | null> {
    const res = await this.pool.query(
      `UPDATE booking.slot_holds sh
       SET status = 'RELEASED', released_at = NOW(),
           release_reason = $2, updated_at = NOW()
       WHERE sh.booking_id = (SELECT id FROM booking.bookings
                              WHERE (id = public.try_uuid($1) OR booking_id = $1 OR legacy_mongo_id = $1)
                              LIMIT 1)
         AND sh.status = 'HELD'
       RETURNING sh.*`,
      [bookingId, reason]
    );
    return res.rows[0] ? mapSlotHoldRow(res.rows[0]) : null;
  }

  /**
   * Expire every hold whose window closed. Returns the expired rows so the
   * sweeper can transition the owning bookings and notify the customer.
   */
  static async expireStale(limit: number = 100): Promise<SlotHoldEntity[]> {
    const res = await this.pool.query(
      `UPDATE booking.slot_holds
       SET status = 'EXPIRED', released_at = NOW(),
           release_reason = 'hold_expired', updated_at = NOW()
       WHERE id IN (
         SELECT id FROM booking.slot_holds
         WHERE status = 'HELD' AND expires_at <= NOW()
         ORDER BY expires_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [limit]
    );
    return res.rows.map(mapSlotHoldRow);
  }

  static async findByBookingId(bookingId: string): Promise<SlotHoldEntity | null> {
    const res = await this.pool.query(
      `SELECT sh.* FROM booking.slot_holds sh
       JOIN booking.bookings b ON b.id = sh.booking_id
       WHERE (b.id = public.try_uuid($1) OR b.booking_id = $1 OR b.legacy_mongo_id = $1)
       ORDER BY sh.created_at DESC
       LIMIT 1`,
      [bookingId]
    );
    return res.rows[0] ? mapSlotHoldRow(res.rows[0]) : null;
  }

  static async findById(id: string): Promise<SlotHoldEntity | null> {
    const res = await this.pool.query(
      `SELECT * FROM booking.slot_holds WHERE id = public.try_uuid($1) LIMIT 1`,
      [id]
    );
    return res.rows[0] ? mapSlotHoldRow(res.rows[0]) : null;
  }

  /** Admin console listing with the joined booking + partner context. */
  static async list(params: {
    status?: string;
    providerId?: string;
    slotDate?: string;
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<{ holds: any[]; total: number }> {
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 20));
    const offset = (page - 1) * limit;

    const conditions: string[] = ['1 = 1'];
    const values: any[] = [];

    if (params.status) {
      values.push(params.status.toUpperCase());
      conditions.push(`sh.status = $${values.length}`);
    }
    if (params.providerId) {
      values.push(String(params.providerId));
      const idx = values.length;
      conditions.push(`sh.provider_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($${idx}) OR legacy_mongo_id = $${idx} LIMIT 1)`);
    }
    if (params.slotDate) {
      values.push(params.slotDate);
      conditions.push(`sh.slot_date = $${values.length}::date`);
    }
    if (params.search && params.search.trim()) {
      values.push(`%${params.search.trim()}%`);
      const idx = values.length;
      conditions.push(`(b.booking_id ILIKE $${idx} OR pu.name ILIKE $${idx} OR cu.name ILIKE $${idx})`);
    }

    const where = conditions.join(' AND ');

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int AS total
       FROM booking.slot_holds sh
       JOIN booking.bookings b ON b.id = sh.booking_id
       LEFT JOIN auth.users pu ON pu.id = sh.provider_id
       LEFT JOIN auth.users cu ON cu.id = b.user_id
       WHERE ${where}`,
      values
    );

    values.push(limit, offset);
    const dataRes = await this.pool.query(
      `SELECT sh.*,
              b.booking_id AS booking_display_id,
              b.status AS booking_status,
              b.payment_status AS booking_payment_status,
              b.payment_method AS booking_payment_method,
              b.scheduled_at AS booking_scheduled_at,
              b.payable_amount AS booking_payable_amount,
              pu.name AS provider_name,
              pu.phone AS provider_phone,
              cu.name AS customer_name,
              cu.phone AS customer_phone,
              ss.subservice_name
       FROM booking.slot_holds sh
       JOIN booking.bookings b ON b.id = sh.booking_id
       LEFT JOIN auth.users pu ON pu.id = sh.provider_id
       LEFT JOIN auth.users cu ON cu.id = b.user_id
       LEFT JOIN catalog.subservices ss ON ss.id = b.subservice_id
       WHERE ${where}
       ORDER BY CASE sh.status WHEN 'HELD' THEN 0 WHEN 'BOOKED' THEN 1 ELSE 2 END,
                sh.expires_at ASC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    return {
      holds: dataRes.rows.map((row) => ({
        ...mapSlotHoldRow(row),
        booking_display_id: row.booking_display_id,
        booking_status: row.booking_status,
        booking_payment_status: row.booking_payment_status,
        booking_payment_method: row.booking_payment_method,
        booking_scheduled_at: row.booking_scheduled_at,
        booking_payable_amount: row.booking_payable_amount != null ? Number(row.booking_payable_amount) : null,
        provider_name: row.provider_name,
        provider_phone: row.provider_phone,
        customer_name: row.customer_name,
        customer_phone: row.customer_phone,
        subservice_name: row.subservice_name,
      })),
      total: countRes.rows[0]?.total || 0,
    };
  }

  static async summary(): Promise<Record<string, number>> {
    const res = await this.pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'HELD')::int AS held,
         COUNT(*) FILTER (WHERE status = 'HELD' AND expires_at <= NOW())::int AS held_expired,
         COUNT(*) FILTER (WHERE status = 'BOOKED')::int AS booked,
         COUNT(*) FILTER (WHERE status = 'RELEASED')::int AS released,
         COUNT(*) FILTER (WHERE status = 'EXPIRED')::int AS expired,
         COUNT(*) FILTER (WHERE status = 'HELD' AND expires_at > NOW() AND expires_at <= NOW() + INTERVAL '5 minutes')::int AS expiring_soon
       FROM booking.slot_holds`
    );
    const row = res.rows[0] || {};
    return {
      held: Number(row.held) || 0,
      held_expired: Number(row.held_expired) || 0,
      expiring_soon: Number(row.expiring_soon) || 0,
      booked: Number(row.booked) || 0,
      released: Number(row.released) || 0,
      expired: Number(row.expired) || 0,
    };
  }
}
