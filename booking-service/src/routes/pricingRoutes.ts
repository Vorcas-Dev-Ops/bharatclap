import express from 'express';
import { generatePricingQuote, getQuoteDetails } from '../controllers/pricingController';
import { protect } from '../middleware/authMiddleware';

const router = express.Router();

// POST /quote stays public (an anonymous visitor may price a service by raw
// coordinates), but a saved address additionally requires a signed-in owner.
router.post('/quote', generatePricingQuote);
// GET /quote/:quoteId returns the customer's own priced sheet, so it is
// protected and ownership-checked — quote ids are timestamp-based and guessable.
router.get('/quote/:quoteId', protect, getQuoteDetails);

export default router;
