/**
 * travelEstimateController.ts — Gate 4B: expose the authoritative
 * TravelTimeService to sibling services over the internal boundary.
 *
 * TravelTimeService is a provider-service singleton (OSRM primary, local
 * Haversine fallback, 5-min grid cache). booking-service owns the
 * scope-change apply path and must account for travel time between a
 * provider's adjacent jobs, but it is a separate process and cannot import
 * this service. This thin wrapper is the one supported way to obtain an
 * estimate cross-service.
 *
 * Design notes:
 *   * Coordinates-only contract: the caller (booking-service) resolves the
 *     two points (a provider's previous job address and the new job address)
 *     from authoritative records; this endpoint performs NO schedule state,
 *     it is a pure geographic estimate — safe to call OUTSIDE booking's
 *     advisory-locked transaction so the network hop never holds a row lock.
 *   * Fail-closed: a missing routing config or an unexpected throw returns
 *     5xx rather than a fabricated estimate, so a caller can never silently
 *     reserve a provider window on an unverified travel time.
 */
import { Request, Response } from 'express';
import { travelTimeService } from '../../services/travel/TravelTimeService';

const isFiniteNumber = (v: any): boolean => typeof v === 'number' && Number.isFinite(v);

/**
 * POST /api/providers/internal/travel-estimate
 * Body: { origin: { lat, lng }, destination: { lat, lng } }
 * Returns the TravelTimeService estimate verbatim.
 */
export const travelEstimateInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const origin = req.body?.origin;
    const destination = req.body?.destination;
    const originLat = Number(origin?.lat);
    const originLng = Number(origin?.lng);
    const destLat = Number(destination?.lat);
    const destLng = Number(destination?.lng);

    if (!(isFiniteNumber(originLat) && isFiniteNumber(originLng) && isFiniteNumber(destLat) && isFiniteNumber(destLng))) {
      res.status(400).json({ error: 'INVALID_COORDINATES', message: 'origin and destination must each carry finite numeric lat and lng' });
      return;
    }

    const estimate = await travelTimeService.getTravelEstimate(
      { lat: originLat, lng: originLng },
      { lat: destLat, lng: destLng }
    );

    res.json({
      durationMinutes: estimate.durationMinutes,
      distanceMeters: estimate.distanceMeters,
      confidenceScore: estimate.confidenceScore,
      providerName: estimate.providerName,
    });
  } catch (error: any) {
    // Fail closed: never hand back a default the caller could mistake for a
    // verified travel time — the caller treats a non-2xx as "cannot validate".
    res.status(502).json({ error: 'TRAVEL_ESTIMATE_UNAVAILABLE', message: error?.message || 'Travel estimate could not be computed' });
  }
};
