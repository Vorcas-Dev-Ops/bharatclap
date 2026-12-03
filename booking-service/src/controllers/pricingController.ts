import { Response } from 'express';
import { AuthRequest } from '../middleware/authMiddleware';
import { pricingEngine } from '../services/pricingEngine';
import { PricingQuoteRepository } from '../repositories/pricingQuoteRepository';
import { getCatalogBatch, checkServiceability } from '../utils/internalApi';
import { getDb } from '../config/db';

/**
 * Resolve a caller's token id (uuid or legacy mongo id) to the canonical
 * auth.users uuid, so every ownership comparison is made against ONE identity.
 */
const resolveCanonicalUserId = async (rawUserId?: string | null): Promise<string | null> => {
  if (!rawUserId) return null;
  const uRes = await getDb().query(
    `SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
    [rawUserId]
  );
  return uRes.rows[0]?.id ? String(uRes.rows[0].id) : String(rawUserId);
};

// POST /api/v1/pricing/quote
export const generatePricingQuote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { items, time_slot, scheduled_date, city, coupon_code, address_id, latitude, longitude } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      res.status(400).json({ message: 'Items array is required for pricing quote' });
      return;
    }

    const db = getDb();
    const rawUserId = req.user?._id;
    const canonicalUserId = await resolveCanonicalUserId(rawUserId);

    // D10: Serviceability validation during quote generation if location is supplied
    let quoteAllowedServiceIds: Set<string> | null = null;
    let quoteLat: number | null = null;
    let quoteLng: number | null = null;
    let quotePincode: string | undefined = undefined;

    if (address_id) {
      // A saved address is personal data. It may only be priced for by the
      // signed-in owner — an anonymous caller may quote by raw coordinates
      // only, never by pointing at somebody else's address id.
      if (!canonicalUserId) {
        res.status(401).json({ message: 'Sign in to price a saved address, or send latitude/longitude instead' });
        return;
      }
      const addrRes = await db.query(
        `SELECT latitude, longitude, pincode, city, user_id FROM auth.addresses
         WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL LIMIT 1`,
        [String(address_id)]
      );
      if (addrRes.rows[0]) {
        if (addrRes.rows[0].user_id && String(addrRes.rows[0].user_id) !== String(canonicalUserId) && String(addrRes.rows[0].user_id) !== String(rawUserId)) {
          res.status(403).json({ message: 'Address does not belong to the authenticated user' });
          return;
        }
        quoteLat = addrRes.rows[0].latitude != null ? Number(addrRes.rows[0].latitude) : null;
        quoteLng = addrRes.rows[0].longitude != null ? Number(addrRes.rows[0].longitude) : null;
        quotePincode = addrRes.rows[0].pincode || undefined;
      }
    } else if (latitude != null && longitude != null) {
      const parsedLat = Number(latitude);
      const parsedLng = Number(longitude);
      if (Number.isFinite(parsedLat) && Number.isFinite(parsedLng) && parsedLat >= -90 && parsedLat <= 90 && parsedLng >= -180 && parsedLng <= 180) {
        quoteLat = parsedLat;
        quoteLng = parsedLng;
      }
    }

    if (quoteLat !== null && quoteLng !== null && !(quoteLat === 0 && quoteLng === 0)) {
      const svcRes = await checkServiceability(quoteLat, quoteLng, quotePincode, true);
      if (svcRes && svcRes.status !== 'LIVE' && svcRes.status !== 'PARTIAL') {
        res.status(422).json({
          error: 'AREA_NOT_SERVICEABLE',
          message: svcRes.message || 'Service is not available in the specified area.',
          status: svcRes.status
        });
        return;
      }
      if (svcRes?.status === 'PARTIAL' && Array.isArray(svcRes.available_service_ids)) {
        quoteAllowedServiceIds = new Set(svcRes.available_service_ids.map(String));
      }
    }

    // Zero-Trust: Fetch authoritative catalog prices, ignoring client-submitted amounts
    const subserviceIds = items.map((i: any) => String(i.subservice_id || i.subserviceId));
    const catalogData = await getCatalogBatch(subserviceIds, [], [], coupon_code ? [coupon_code] : []);
    const subserviceMap = new Map((catalogData.subservices || []).map((s: any) => [String(s.id || s._id), s]));

    if (quoteAllowedServiceIds) {
      for (const item of items) {
        const subservice: any = subserviceMap.get(String(item.subservice_id || item.subserviceId));
        const svc = subservice?.service_id;
        const candidateIds = [
          svc?.id,
          svc?._id,
          svc?.legacy_mongo_id,
          typeof svc === 'string' ? svc : null
        ].filter(Boolean).map(String);

        const isAllowed = candidateIds.some(cid => quoteAllowedServiceIds.has(cid));
        if (candidateIds.length > 0 && !isAllowed) {
          res.status(422).json({
            error: 'SERVICE_NOT_AVAILABLE_IN_AREA',
            message: `Service "${subservice?.name || 'Selected item'}" is not available in this area.`
          });
          return;
        }
      }
    }

    const validatedItems = items.map((i: any) => {
      const subservice = subserviceMap.get(String(i.subservice_id || i.subserviceId));
      let basePrice = Number(subservice?.base_price || 0);
      if (i.package_name && Array.isArray(subservice?.packages)) {
        const pkg = subservice.packages.find((p: any) => p.name === i.package_name || p.package_name === i.package_name);
        if (pkg && pkg.price) basePrice = Number(pkg.price);
      }
      return {
        subserviceId: String(i.subservice_id || i.subserviceId),
        quantity: Number(i.quantity) || 1,
        price: basePrice,
        packageName: i.package_name,
        categoryId: i.categoryId ? String(i.categoryId) : undefined,
        // time_block (migration 064): forward the requested job length and the
        // option/add-on selections so the engine resolves the price + duration
        // server-side instead of misreading the base price as minutes.
        durationMinutes: Number(i.duration_minutes ?? i.durationMinutes) || undefined,
        selections: i.selections ? {
          variantId: i.selections.variantId || i.selections.variant_id || undefined,
          options: i.selections.options || i.selections.option_choices || undefined,
          addonIds: i.selections.addonIds || i.selections.addons || undefined,
        } : undefined,
      };
    });

    const quoteResult = await pricingEngine.calculateQuote({
      userId: canonicalUserId ? String(canonicalUserId) : '',
      items: validatedItems,
      timeSlot: time_slot,
      scheduledDate: scheduled_date ? new Date(scheduled_date) : new Date(),
      city: city || 'Bangalore',
      couponCode: coupon_code
    });

    const quoteId = `QT-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes TTL

    const newQuote = await PricingQuoteRepository.create({
      quote_id: quoteId,
      user_id: canonicalUserId ? String(canonicalUserId) : '00000000-0000-0000-0000-000000000000',
      items: quoteResult.items,
      subtotal: quoteResult.subtotal,
      slot_charge: quoteResult.slot_charge,
      membership_discount: quoteResult.membership_discount,
      coupon_discount: quoteResult.coupon_discount,
      tax_amount: quoteResult.tax_amount,
      final_total: quoteResult.final_total,
      pricingSnapshot: quoteResult.pricingSnapshot,
      hmacSignature: quoteResult.hmacSignature,
      status: 'ACTIVE',
      expires_at: expiresAt
    });

    res.status(201).json({
      success: true,
      quote_id: newQuote.quote_id,
      expires_at: newQuote.expires_at,
      subtotal: newQuote.subtotal,
      slot_charge: newQuote.slot_charge,
      membership_discount: newQuote.membership_discount,
      coupon_discount: newQuote.coupon_discount,
      tax_amount: newQuote.tax_amount,
      final_total: newQuote.final_total,
      hmacSignature: newQuote.hmacSignature,
      explainabilityTrace: newQuote.pricingSnapshot?.explainabilityTrace || []
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
};

// GET /api/v1/pricing/quote/:quoteId
export const getQuoteDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { quoteId } = req.params;
    const quote = await PricingQuoteRepository.findByQuoteId(quoteId);

    if (!quote) {
      res.status(404).json({ message: 'Quote not found' });
      return;
    }

    // A quote is the customer's own priced sheet (items, tax split, discount
    // and commission rules). Quote ids are timestamp-based and therefore
    // guessable, so the read is restricted to the owner (admins excepted).
    const callerId = await resolveCanonicalUserId(req.user?._id);
    const role = String(req.user?.role || '').toLowerCase();
    const isAdmin = (role === 'admin' || role === 'super_admin') && !!req.user?.admin_role;
    if (!isAdmin && (!callerId || String(quote.user_id) !== String(callerId))) {
      res.status(403).json({ message: 'Not authorized to view this quote' });
      return;
    }

    const isExpired = new Date() > quote.expires_at;

    res.json({
      quote_id: quote.quote_id,
      status: isExpired ? 'EXPIRED' : quote.status,
      final_total: quote.final_total,
      slot_charge: quote.slot_charge,
      pricingSnapshot: quote.pricingSnapshot,
      expires_at: quote.expires_at
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
};
