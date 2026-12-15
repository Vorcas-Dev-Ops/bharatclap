import express from 'express';
import { getSettings, updateSettings, triggerOrphanImagesCleanup } from '../controllers/settingsController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// Platform settings drive pricing, tax and the storefront copy, so the WRITE
// carries `settings:edit` — the same cell the admin BFF's SETTINGS_EDIT maps
// to, and a cell no sub-role holds (super_admin only through the wildcard
// ceiling). It previously carried a bare `admin` guard, so any admin
// sub-role could rewrite the platform configuration.
router.get('/', getSettings);
router.put('/', protect, admin, checkPermission('settings', 'edit'), updateSettings);
router.post('/clean-orphan-images', protect, admin, checkPermission('settings', 'edit'), triggerOrphanImagesCleanup);

export default router;
