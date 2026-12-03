import { Router } from 'express';
import { SearchController } from '../controllers/search.controller';
import { requirePermission } from '../middlewares/permissionMiddleware';
import { AdminPermission } from '../types/permissions';

const router = Router();

// GET /api/v1/admin/search
router.get('/', requirePermission(AdminPermission.SEARCH_VIEW), SearchController.globalSearch);

export default router;
