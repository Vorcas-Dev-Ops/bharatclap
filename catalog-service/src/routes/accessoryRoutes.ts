import express from 'express';
import {
  getAccessories,
  getAccessoryById,
  createAccessory,
  updateAccessory,
  deleteAccessory,
} from '../controllers/accessoryController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// Reads stay PUBLIC: the provider shop (web + Flutter) lists accessories
// without an admin session, and the customer booking flow prices add-ons from
// the same catalogue.
//
// Writes are ADMIN + `catalog:update`. They used to be mounted with NO guard
// at all, so anyone who could reach the gateway could rewrite the catalogue
// (price, category, status) — and `/api/accessories` is not under the
// gateway's `/api/admin/*` gate, so there was no second line of defence.
router.get('/', getAccessories);
router.get('/:id', getAccessoryById);
router.post('/', protect, admin, checkPermission('catalog', 'update'), createAccessory);
router.put('/:id', protect, admin, checkPermission('catalog', 'update'), updateAccessory);
router.delete('/:id', protect, admin, checkPermission('catalog', 'update'), deleteAccessory);

export default router;
