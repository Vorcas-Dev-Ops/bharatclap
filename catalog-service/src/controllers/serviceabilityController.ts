import { Request, Response } from 'express';
import { ServiceabilityRepository } from '../repositories/serviceabilityRepository';
import { getCache, setCache } from '../config/redis';

// @desc    Check serviceability for a location
// @route   GET /api/serviceability?lat=&lng=&pincode=
// @access  Public
export const checkServiceability = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawLat = req.query.lat ? parseFloat(req.query.lat as string) : null;
    const rawLng = req.query.lng ? parseFloat(req.query.lng as string) : null;
    const pincode = req.query.pincode ? String(req.query.pincode).trim() : undefined;

    // D1: Reject NaN, Infinity, out-of-range coordinates
    const lat = rawLat !== null && Number.isFinite(rawLat) && rawLat >= -90 && rawLat <= 90 ? rawLat : null;
    const lng = rawLng !== null && Number.isFinite(rawLng) && rawLng >= -180 && rawLng <= 180 ? rawLng : null;

    // D2: Reject partial coordinates (lat without lng or vice versa)
    if ((rawLat != null || rawLng != null) && (lat == null || lng == null)) {
      res.status(400).json({ message: 'Invalid or incomplete coordinates. Provide valid lat (-90 to 90) and lng (-180 to 180).' });
      return;
    }

    if (lat == null && lng == null && !pincode) {
      res.status(400).json({ message: 'Provide lat+lng or pincode' });
      return;
    }

    // D7 + Section 1 Security: Only authenticated internal callers can invoke authoritative mode.
    // Public requests attempting to pass authoritative=true/x-authoritative are forced into the cached path.
    const internalKey = process.env.INTERNAL_SERVICE_KEY;
    const providedKey = req.headers['x-internal-service-key'];
    const isInternalCaller = Boolean(internalKey && providedKey === internalKey);
    const isAuthoritative = isInternalCaller && (req.query.authoritative === 'true' || req.headers['x-authoritative'] === 'true');

    const cacheKey = !isAuthoritative
      ? (lat != null && lng != null
          ? `svc:geo:${lat.toFixed(3)}:${lng.toFixed(3)}:${pincode || ''}`
          : `svc:pin:${pincode}`)
      : null;

    if (cacheKey) {
      const cached = await getCache(cacheKey);
      if (cached) {
        res.json(JSON.parse(cached));
        return;
      }
    }

    const result = lat != null && lng != null
      ? await ServiceabilityRepository.checkByCoordinates(lat, lng, pincode)
      : await ServiceabilityRepository.checkByPincode(pincode!);

    if (cacheKey) {
      await setCache(cacheKey, result, 300); // 5 min TTL
    }
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all public cities
// @route   GET /api/cities
// @access  Public
export const getCities = async (_req: Request, res: Response): Promise<void> => {
  try {
    const cacheKey = 'svc:cities';
    const cached = await getCache(cacheKey);
    if (cached) {
      res.json(JSON.parse(cached));
      return;
    }

    const cities = await ServiceabilityRepository.getCities();
    await setCache(cacheKey, cities, 3600); // 1 hour
    res.json(cities);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Join waitlist for a city/area
// @route   POST /api/serviceability/waitlist
// @access  Public (optionally authenticated)
export const joinWaitlist = async (req: Request, res: Response): Promise<void> => {
  try {
    const { city_id, mobile, email, pincode, latitude, longitude, consent_given } = req.body;

    if (!city_id) {
      res.status(400).json({ message: 'city_id is required' });
      return;
    }
    if (!consent_given) {
      res.status(400).json({ message: 'Consent is required to join the waitlist' });
      return;
    }

    const user_id = (req as any).user?.id || undefined;

    const result = await ServiceabilityRepository.joinWaitlist({
      user_id,
      mobile,
      email,
      city_id,
      pincode,
      latitude,
      longitude,
      consent_given,
    });

    res.status(result.already_existed ? 200 : 201).json({
      message: result.already_existed
        ? "You're already on the waitlist!"
        : "You've been added to the waitlist. We'll notify you when we launch!",
      waitlist_id: result.id,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Withdraw waitlist consent (DPDP compliance)
// @route   DELETE /api/serviceability/waitlist/:cityId
// @access  Private (authenticated)
export const withdrawWaitlist = async (req: Request, res: Response): Promise<void> => {
  try {
    const user_id = (req as any).user?.id;
    if (!user_id) {
      res.status(401).json({ message: 'Authentication required' });
      return;
    }

    const cityId = req.params.cityId as string;
    const withdrawn = await ServiceabilityRepository.withdrawWaitlist(user_id, cityId);

    if (!withdrawn) {
      res.status(404).json({ message: 'No active waitlist entry found' });
      return;
    }

    res.json({ message: 'Waitlist consent withdrawn successfully' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
