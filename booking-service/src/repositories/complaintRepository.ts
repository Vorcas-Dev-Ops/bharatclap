import { Pool } from 'pg';
import { getDb } from '../config/db';

export interface ComplaintEntity {
  id: string;
  _id: string;
  booking_id: string | null;
  bookingId: string | null;
  user_id: string;
  userId: string;
  description: string;
  status: 'open' | 'in_progress' | 'resolved' | 'closed';
  ticket_number?: string | null;
  category?: string | null;
  subject?: string | null;
  resolved_at?: Date | null;
  created_at: Date;
  createdAt: Date;
  updated_at: Date;
  updatedAt: Date;
}

export const mapComplaintRow = (row: any): ComplaintEntity => {
  if (!row) return null as any;
  const idStr = String(row.id);

  return {
    id: idStr,
    _id: idStr,
    booking_id: row.booking_id ? String(row.booking_id) : null,
    bookingId: row.booking_id ? String(row.booking_id) : null,
    user_id: String(row.user_id),
    userId: String(row.user_id),
    description: row.description,
    status: row.status || 'open',
    ticket_number: row.ticket_number || null,
    category: row.category || null,
    subject: row.subject || null,
    resolved_at: row.resolved_at ? new Date(row.resolved_at) : null,
    created_at: new Date(row.created_at || Date.now()),
    createdAt: new Date(row.created_at || Date.now()),
    updated_at: new Date(row.updated_at || Date.now()),
    updatedAt: new Date(row.updated_at || Date.now()),
  };
};

export class ComplaintRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async findById(id: string): Promise<ComplaintEntity | null> {
    const res = await this.pool.query(
      `SELECT * FROM booking.complaints WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
      [id]
    );
    return res.rows[0] ? mapComplaintRow(res.rows[0]) : null;
  }

  static async findByBookingId(bookingId: string): Promise<ComplaintEntity[]> {
    const res = await this.pool.query(
      `SELECT * FROM booking.complaints WHERE booking_id::text = $1 OR legacy_mongo_id = $1 ORDER BY created_at DESC`,
      [bookingId]
    );
    return res.rows.map(mapComplaintRow);
  }

  static async findByUserId(userId: string): Promise<ComplaintEntity[]> {
    const res = await this.pool.query(
      `SELECT * FROM booking.complaints
       WHERE user_id = public.try_uuid($1) OR user_id = (SELECT id FROM auth.users WHERE legacy_mongo_id = $1 LIMIT 1)
       ORDER BY created_at DESC`,
      [userId]
    );
    return res.rows.map(mapComplaintRow);
  }

  static async findByUserIdPaged(
    userId: string,
    page: number,
    limit: number,
    status?: string
  ): Promise<{ rows: ComplaintEntity[]; total: number }> {
    const where = `WHERE (user_id = public.try_uuid($1) OR user_id = (SELECT id FROM auth.users WHERE legacy_mongo_id = $1 LIMIT 1))
       ${status ? 'AND status = $3' : ''}`;
    const countWhere = `WHERE (user_id = public.try_uuid($1) OR user_id = (SELECT id FROM auth.users WHERE legacy_mongo_id = $1 LIMIT 1))
       ${status ? 'AND status = $2' : ''}`;
    const params: any[] = status ? [userId, limit, status] : [userId, limit];
    const countParams: any[] = status ? [userId, status] : [userId];
    const offset = (page - 1) * limit;
    const [countRes, dataRes] = await Promise.all([
      this.pool.query(`SELECT COUNT(*)::int AS total FROM booking.complaints ${countWhere}`, countParams),
      this.pool.query(
        `SELECT * FROM booking.complaints ${where} ORDER BY created_at DESC LIMIT $2 OFFSET ${offset}`,
        params
      )
    ]);
    return { rows: dataRes.rows.map(mapComplaintRow), total: countRes.rows[0]?.total || 0 };
  }

  /**
   * The caller's most recent ticket with the same text against the same
   * booking (or both without one), raised within the last few seconds.
   */
  static async findRecentDuplicate(
    userId: string,
    description: string,
    bookingId: string | null,
    withinSeconds: number
  ): Promise<ComplaintEntity | null> {
    const res = await this.pool.query(
      `SELECT * FROM booking.complaints
        WHERE user_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1)
          AND description = $2
          AND booking_id IS NOT DISTINCT FROM
              (SELECT id FROM booking.bookings
                WHERE id = public.try_uuid($3::text) OR legacy_mongo_id = $3 OR booking_id = $3
                LIMIT 1)
          AND created_at > NOW() - make_interval(secs => $4::double precision)
        ORDER BY created_at DESC
        LIMIT 1`,
      [userId, description, bookingId, withinSeconds]
    );
    return res.rows[0] ? mapComplaintRow(res.rows[0]) : null;
  }

  static async create(data: {
    bookingId?: string | null;
    userId: string;
    description: string;
    status?: string;
    category?: string | null;
    subject?: string | null;
  }): Promise<ComplaintEntity> {
    // ticket_number is derived from the generated uuid in the same statement
    // so retries/backfill stay deterministic (matches migration 081).
    const res = await this.pool.query(
      `WITH ticket_id AS (
         SELECT gen_random_uuid() AS id
       )
       INSERT INTO booking.complaints (
         id, booking_id, user_id, description, status, category, subject, ticket_number
       )
       SELECT t.id,
              (SELECT id FROM booking.bookings
                WHERE id = public.try_uuid($1::text) OR legacy_mongo_id = $1 OR booking_id = $1
                LIMIT 1),
              (SELECT id FROM auth.users WHERE id = public.try_uuid($2::text) OR legacy_mongo_id = $2 LIMIT 1),
              $3, $4, $5, $6,
              'TKT-' || upper(substr(replace(t.id::text, '-', ''), 1, 8))
         FROM ticket_id t
        RETURNING *`,
      [
        data.bookingId || null,
        data.userId,
        data.description,
        data.status || 'open',
        data.category || null,
        data.subject || null,
      ]
    );
    return mapComplaintRow(res.rows[0]);
  }

  static async updateStatus(id: string, status: string): Promise<ComplaintEntity | null> {
    const res = await this.pool.query(
      `UPDATE booking.complaints
       SET status = $1,
           resolved_at = CASE WHEN $1 IN ('resolved', 'closed') THEN COALESCE(resolved_at, NOW()) ELSE NULL END,
           updated_at = NOW()
       WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2
       RETURNING *`,
      [status, id]
    );
    return res.rows[0] ? mapComplaintRow(res.rows[0]) : null;
  }

  static async addMessage(data: {
    complaintId: string;
    senderType: 'customer' | 'provider' | 'admin';
    senderId: string | null;
    body: string;
  }): Promise<any> {
    const res = await this.pool.query(
      `INSERT INTO booking.complaint_messages (complaint_id, sender_type, sender_id, body)
       VALUES (public.try_uuid($1), $2, public.try_uuid($3), $4)
       RETURNING id, complaint_id, sender_type, sender_id, body, created_at`,
      [data.complaintId, data.senderType, data.senderId, data.body]
    );
    return res.rows[0];
  }

  static async listMessages(complaintId: string): Promise<any[]> {
    const res = await this.pool.query(
      `SELECT id, complaint_id, sender_type, sender_id, body, created_at
       FROM booking.complaint_messages
       WHERE complaint_id = public.try_uuid($1)
       ORDER BY created_at ASC`,
      [complaintId]
    );
    return res.rows;
  }
}
