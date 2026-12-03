import { Request, Response } from 'express';
import { ComplaintRepository } from '../repositories/complaintRepository';
import { AuthRequest } from '../middleware/authMiddleware';
import { getDb } from '../config/db';
import { getUsersBatch, getCatalogBatch, sendAdminNotification, sendNotification } from '../utils/internalApi';

const populateComplaints = async (complaints: any[]) => {
  if (!complaints || complaints.length === 0) return [];

  const userIds    = [...new Set(complaints.map(c => c.user_id?.toString()).filter(Boolean))];
  const bookingIds = [...new Set(complaints.map(c => c.booking_id?.toString()).filter(Boolean))];

  const db = getDb();
  const [users, bookingsRes] = await Promise.all([
    getUsersBatch(userIds),
    db.query(`SELECT id, booking_id, user_id, provider_id, status FROM booking.bookings WHERE id::text = ANY($1::text[])`, [bookingIds])
  ]);

  const userMap    = new Map(users.map((u: any) => [String(u._id), u]));
  const bookingMap = new Map(bookingsRes.rows.map((b: any) => [String(b.id), b]));

  return complaints.map(c => ({
    ...c,
    user_id:    userMap.get(String(c.user_id))    || c.user_id,
    booking_id: bookingMap.get(String(c.booking_id)) || c.booking_id
  }));
};

// @desc    Get all complaints
// @route   GET /api/complaints
// @access  Private/Admin
export const getComplaints = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const offset = (page - 1) * limit;

    const db = getDb();
    const [countRes, dataRes] = await Promise.all([
      db.query(`SELECT COUNT(*)::int AS total FROM booking.complaints`),
      db.query(`SELECT * FROM booking.complaints ORDER BY created_at DESC LIMIT $1 OFFSET $2`, [limit, offset])
    ]);

    const total = countRes.rows[0]?.total || 0;
    const populated = await populateComplaints(dataRes.rows);
    res.json({ data: populated, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get complaints by user ID
// @route   GET /api/complaints/user/:userId
// @access  Private/Admin
export const getComplaintsByUserId = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const offset = (page - 1) * limit;

    const db = getDb();
    const [countRes, dataRes] = await Promise.all([
      db.query(
        `SELECT COUNT(*)::int AS total FROM booking.complaints
         WHERE user_id = public.try_uuid($1) OR user_id = (SELECT id FROM auth.users WHERE legacy_mongo_id = $1 LIMIT 1)`,
        [req.params.userId]
      ),
      db.query(
        `SELECT * FROM booking.complaints
         WHERE user_id = public.try_uuid($1) OR user_id = (SELECT id FROM auth.users WHERE legacy_mongo_id = $1 LIMIT 1)
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [req.params.userId, limit, offset]
      )
    ]);

    const total = countRes.rows[0]?.total || 0;
    const populated = await populateComplaints(dataRes.rows);
    res.json({ data: populated, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Submit a support ticket (booking reference optional)
// @route   POST /api/complaints
// @access  Private
const TICKET_CATEGORIES = [
  'Booking Issue', 'Payment Issue', 'Refund Request', 'Provider Issue',
  'Customer Issue', 'Technical Issue', 'Account Issue', 'General Enquiry'
];

// A second identical submission inside this window is treated as a repeat of
// the first (double tap, retry after a timeout) rather than a new ticket.
const DUPLICATE_TICKET_WINDOW_SECONDS = 120;

export const submitComplaint = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { booking_id, complaint, description, subject, category } = req.body;
    const complaintText = String(complaint || description || '').trim();
    const cleanSubject = String(subject || '').trim().slice(0, 200);
    const cleanCategory = TICKET_CATEGORIES.includes(category) ? category : 'General Enquiry';

    if (!complaintText || complaintText.length < 5) {
      res.status(400).json({ message: 'Please describe your issue (at least 5 characters).' });
      return;
    }
    if (complaintText.length > 4000) {
      res.status(400).json({ message: 'Description is too long (max 4000 characters).' });
      return;
    }

    const callerId = String(req.user?._id || '');
    if (!callerId) {
      res.status(401).json({ message: 'Not authorized' });
      return;
    }

    // A booking reference is optional but must resolve when provided, and the
    // caller must be on that booking (its customer or its professional). Store
    // the canonical uuid so display references share duplicate detection.
    let canonicalBookingId: string | null = null;
    if (booking_id) {
      const db = getDb();
      const bRes = await db.query(
        `SELECT id, user_id, provider_id FROM booking.bookings
         WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1
         LIMIT 1`,
        [booking_id]
      );
      const booking = bRes.rows[0];
      if (!booking) {
        res.status(400).json({ message: 'The booking reference provided does not exist.' });
        return;
      }
      canonicalBookingId = String(booking.id);
      const role = (req.user?.role || '').toLowerCase();
      const isAdmin = (role === 'admin' || role === 'super_admin') && Boolean((req.user as any)?.admin_role);
      const onBooking = String(booking.user_id) === callerId
        || (booking.provider_id != null && String(booking.provider_id) === callerId);
      if (!isAdmin && !onBooking) {
        res.status(403).json({ message: 'You can only raise a ticket for your own booking.' });
        return;
      }
    }

    const duplicate = await ComplaintRepository.findRecentDuplicate(
      callerId, complaintText, canonicalBookingId, DUPLICATE_TICKET_WINDOW_SECONDS
    );
    if (duplicate) {
      res.status(200).json(duplicate);
      return;
    }

    const newComplaint = await ComplaintRepository.create({
      bookingId: canonicalBookingId,
      userId: callerId,
      description: complaintText,
      subject: cleanSubject || complaintText.slice(0, 120),
      category: cleanCategory,
      status: 'open'
    });

    if (!newComplaint) {
      res.status(400).json({ message: 'Could not create the ticket. Please try again.' });
      return;
    }

    await sendAdminNotification(
      'New Support Ticket',
      `${newComplaint.ticket_number || ''} ${cleanCategory}: "${(cleanSubject || complaintText).substring(0, 60)}"`,
      'system_alert',
      { complaint_id: newComplaint.id, booking_id: newComplaint.booking_id }
    );

    res.status(201).json(newComplaint);
  } catch (error: any) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    List the caller's own support tickets
// @route   GET /api/complaints/my
// @access  Private
export const getMyComplaints = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const status = ['open', 'in_progress', 'resolved', 'closed'].includes(String(req.query.status))
      ? String(req.query.status) : undefined;

    const userId = String(req.user?._id || '');
    const { rows, total } = await ComplaintRepository.findByUserIdPaged(userId, page, limit, status);
    res.json({ data: rows, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    One ticket with its reply thread (owner or admin only)
// @route   GET /api/complaints/:id
// @access  Private
export const getComplaintById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const complaint = await ComplaintRepository.findById(req.params.id as string);
    if (!complaint) {
      res.status(404).json({ message: 'Ticket not found' });
      return;
    }
    const role = (req.user?.role || '').toLowerCase();
    const isAdmin = (role === 'admin' || role === 'super_admin') && Boolean((req.user as any)?.admin_role);
    const isOwner = String(complaint.user_id) === String(req.user?._id);
    if (!isAdmin && !isOwner) {
      res.status(403).json({ message: 'Not your ticket' });
      return;
    }
    const messages = await ComplaintRepository.listMessages(complaint.id);
    res.json({ data: { ...complaint, messages } });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Reply inside a ticket thread
// @route   POST /api/complaints/:id/messages
// @access  Private (ticket owner or admin)
export const addComplaintMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = String(req.body?.body || req.body?.message || '').trim();
    if (!body || body.length > 4000) {
      res.status(400).json({ message: 'Message must be between 1 and 4000 characters.' });
      return;
    }

    const complaint = await ComplaintRepository.findById(req.params.id as string);
    if (!complaint) {
      res.status(404).json({ message: 'Ticket not found' });
      return;
    }
    const role = (req.user?.role || '').toLowerCase();
    const isAdmin = (role === 'admin' || role === 'super_admin') && Boolean((req.user as any)?.admin_role);
    const isOwner = String(complaint.user_id) === String(req.user?._id);
    if (!isAdmin && !isOwner) {
      res.status(403).json({ message: 'Not your ticket' });
      return;
    }
    if (complaint.status === 'closed' && !isAdmin) {
      res.status(400).json({ message: 'This ticket is closed. Please raise a new one.' });
      return;
    }

    const senderType = isAdmin ? 'admin' : role === 'provider' ? 'provider' : 'customer';
    const message = await ComplaintRepository.addMessage({
      complaintId: complaint.id,
      senderType,
      senderId: String(req.user?._id || '') || null,
      body,
    });

    // An admin reply moves an untouched open ticket into progress; a customer
    // or provider reply on a resolved ticket re-opens it for the support queue.
    if (isAdmin && complaint.status === 'open') {
      await ComplaintRepository.updateStatus(complaint.id, 'in_progress');
    } else if (!isAdmin && complaint.status === 'resolved') {
      await ComplaintRepository.updateStatus(complaint.id, 'open');
    }

    if (isAdmin) {
      sendNotification(
        complaint.user_id.toString(),
        'Support Ticket Reply',
        `Our team replied to your ticket ${complaint.ticket_number || ''}: "${body.substring(0, 80)}${body.length > 80 ? '…' : ''}"`,
        'system_alert',
        { complaint_id: complaint.id }
      ).catch(err => console.error('[NOTIFICATION] Failed to send ticket reply notification:', err));
    } else {
      sendAdminNotification(
        senderType === 'provider' ? 'Ticket Reply from Provider' : 'Ticket Reply from Customer',
        `${complaint.ticket_number || ''}: "${body.substring(0, 60)}${body.length > 60 ? '…' : ''}"`,
        'system_alert',
        { complaint_id: complaint.id }
      ).catch(err => console.error('[NOTIFICATION] Failed to send ticket reply alert:', err));
    }

    res.status(201).json({ data: message });
  } catch (error: any) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Update complaint status
// @route   PUT /api/complaints/:id
// @access  Private/Admin
export const updateComplaintStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const { status } = req.body;
    if (!['open', 'in_progress', 'resolved', 'closed'].includes(String(status))) {
      res.status(400).json({ message: 'Invalid status. Use open, in_progress, resolved or closed.' });
      return;
    }
    const complaint = await ComplaintRepository.updateStatus(req.params.id as string, status);
    if (!complaint) {
      res.status(404).json({ message: 'Complaint not found' });
      return;
    }

    sendNotification(
      complaint.user_id.toString(),
      'Support Ticket Update',
      `Your support complaint #${complaint.id.slice(-6).toUpperCase()} status has been updated to '${status}'.`,
      'system_alert',
      { complaint_id: complaint.id, status }
    ).catch(err => console.error('[NOTIFICATION] Failed to send support ticket update:', err));

    res.json(complaint);
  } catch (error: any) {
    res.status(400).json({ message: error.message });
  }
};
