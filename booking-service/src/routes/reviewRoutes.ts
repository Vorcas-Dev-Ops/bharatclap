import express from 'express';
import { getProviderReviews, getMyReviews, getMySubmittedReviews, createReview, updateReview, deleteReview } from '../controllers/reviewController';
import { protect } from '../middleware/authMiddleware';

const router = express.Router();

router.get('/my', protect, getMyReviews);
// Reviews the signed-in customer wrote. Literal segment, kept ahead of /:id.
router.get('/submitted', protect, getMySubmittedReviews);
router.get('/provider/:providerId', getProviderReviews);
router.post('/', protect, createReview);
router.put('/:id', protect, updateReview);
router.delete('/:id', protect, deleteReview);

export default router;
