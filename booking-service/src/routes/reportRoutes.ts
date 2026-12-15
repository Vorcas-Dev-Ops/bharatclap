import express from 'express';
import { getReportsData } from '../controllers/reportController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// The reports surface exports customer and revenue data. The admin BFF gates
// it with REPORT_EXPORT (finance_admin + super_admin); the dotted
// `reports:view` cell mirrors that ceiling so the export cannot be reached
// directly through the gateway by a role that may not see the page.
router.get('/', protect, admin, checkPermission('reports', 'view'), getReportsData);

export default router;
