import express from 'express';
import { 
  getNotifications, markAsRead, deleteNotification, createNotification, enqueueNotification,
  getAdminNotifications, markAdminAsRead, deleteAdminNotification,
  markAsDelivered, markAsSeen, sendEmailNotification, listStuckEmails
} from '../controllers/notificationController';
import { protect, admin, internalOrAdmin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// Admin routes (must be before /:id routes to avoid matching 'admin' as an id)
// The admin inbox is a `notifications:view` surface (every sub-role holds it,
// so the admin header bell keeps working for all of them), while deleting a
// notification record is a `notifications:update` write (operations_admin and
// super_admin). Both previously carried a bare `admin` guard.
router.get('/admin', protect, admin, checkPermission('notifications', 'view'), getAdminNotifications);
router.put('/admin/:id/read', protect, admin, checkPermission('notifications', 'view'), markAdminAsRead);
router.delete('/admin/:id', protect, admin, checkPermission('notifications', 'update'), deleteAdminNotification);

router.route('/')
  .get(protect, getNotifications)
  // Internal services (booking/refund/...) authenticate with x-internal-service-key;
  // admins with a JWT. Anonymous callers must never be able to write here: the
  // endpoint can create fan-out rows for every user on the platform.
  .post(internalOrAdmin, createNotification);

router.post('/enqueue', internalOrAdmin, enqueueNotification);

// Central transactional-email pipeline. Internal services (x-internal-service-key)
// or an admin enqueue; every send is retried, deduped and recorded.
router.post('/email', internalOrAdmin, sendEmailNotification);
// Operational read for the admin monitoring surface (must precede /:id routes).
router.get('/email/stuck', protect, admin, checkPermission('notifications', 'view'), listStuckEmails);

// Bulk mark all as seen (must be before /:id routes)
router.put('/seen', protect, markAsSeen);

router.put('/:id/read', protect, markAsRead);
router.put('/:id/delivered', protect, markAsDelivered);
router.delete('/:id', protect, deleteNotification);

export default router;

