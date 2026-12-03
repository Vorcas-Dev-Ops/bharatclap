/**
 * scheduleValidation.ts — Gate 4B provider-schedule validation for scope-change
 * amendments. Pure, side-effect-free helpers so the arithmetic is unit-testable
 * without a database or a network hop; all I/O (catalog durations, the
 * TravelTimeService estimate via provider-service, the authoritative overlap
 * query) lives in scopeChangeController.
 *
 * The model (decided for Gate 4B):
 *   * serviceStart = the effective start of the amended visit — the existing
 *     scheduled_at (+ booking_time time-of-day), or a customer-APPROVED
 *     rescheduled start when one was agreed.
 *   * revisedEnd   = serviceStart + revisedDurationMinutes.
 *   * guard        = travelMinutes (from the provider's previous job address to
 *     this job) + a configurable service-preparation buffer.
 *   * The provider must be free across [serviceStart - guard, revisedEnd]; an
 *     overlap of any live assignment (or its travel/buffer tail) into that
 *     window is a conflict. Travel/buffer widen the window; the widening never
 *     shrinks below the service block itself.
 *
 * Money is never computed here — this is schedule state only.
 */

export interface ServiceWindow {
  from: Date;
  to: Date;
  revisedEnd: Date;
  guardMinutes: number;
  travelMinutes: number;
  prepBufferMinutes: number;
  serviceStartMs?: number;
}

/** Requirement 1: revised duration (minutes) from the approved revised scope. */
export const revisedDurationFromSnapshot = (snap: any): number | null => {
  const d = snap?.estimated_duration;
  if (d == null) return null;
  const n = Number(d);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};

/** Sum catalog base durations over the requested items (base * quantity). */
export const sumCatalogDurations = (
  items: Array<{ subserviceId: string; quantity: number }>,
  durationById: Map<string, number>
): number | null => {
  let total = 0;
  for (const it of items) {
    const base = durationById.get(String(it.subserviceId));
    if (base == null || !Number.isFinite(base) || base <= 0) return null;
    total += base * (it.quantity || 1);
  }
  return total > 0 ? Math.round(total) : null;
};

/**
 * Resolve the effective service start. A customer-approved reschedule (req 8)
 * supplies both a new date and a "hh:mm AM/PM" time-of-day; without one the
 * booking keeps its scheduled_at (with booking_time applied as time-of-day,
 * mirroring dispatchController.parseBookingStart).
 */
export const resolveServiceStart = (input: {
  scheduledAt?: Date | string | null;
  bookingTime?: string | null;
  rescheduledAt?: Date | string | null;
  rescheduledTime?: string | null;
}): Date | null => {
  const base = input.rescheduledAt ?? input.scheduledAt;
  if (!base) return null;
  const date = new Date(base);
  if (isNaN(date.getTime())) return null;
  const timeStr = input.rescheduledAt != null ? input.rescheduledTime : (input.bookingTime ?? input.rescheduledTime);
  return timeStr ? applyTimeOfDay(date, timeStr) : date;
};

/** Apply a "hh:mm", "h:mm AM/PM" or "h AM" time-of-day onto `date`. */
export const applyTimeOfDay = (date: Date, timeStr: string): Date => {
  const match = String(timeStr).match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!match) return date;
  let h = parseInt(match[1], 10);
  const m = match[2] ? parseInt(match[2], 10) : 0;
  const period = match[3] ? match[3].toLowerCase() : null;
  if (period === 'pm' && h < 12) h += 12;
  if (period === 'am' && h === 12) h = 0;
  const out = new Date(date.getTime());
  out.setHours(h, m, 0, 0);
  return out;
};

/** Requirements 2, 4, 5: build the guard-widened provider window. */
export const computeServiceWindow = (input: {
  serviceStart: Date;
  revisedDurationMinutes: number;
  travelMinutes?: number | null;
  prepBufferMinutes: number;
}): ServiceWindow => {
  const revisedEnd = new Date(input.serviceStart.getTime() + input.revisedDurationMinutes * 60000);
  const travel = input.travelMinutes == null || !Number.isFinite(Number(input.travelMinutes))
    ? 0 : Math.max(0, Math.round(Number(input.travelMinutes)));
  const prep = Math.max(0, Math.round(Number(input.prepBufferMinutes) || 0));
  // Guard = travel + prep for the incoming leg. It is floored at the prep
  // buffer so a resolved-but-tiny travel estimate still reserves preparation
  // time and never collapses the window to just the service block.
  const guardMinutes = Math.max(travel + prep, prep);
  return {
    from: new Date(input.serviceStart.getTime() - guardMinutes * 60000),
    to: revisedEnd,
    revisedEnd,
    guardMinutes,
    travelMinutes: travel,
    prepBufferMinutes: prep,
    serviceStartMs: input.serviceStart.getTime(),
  };
};

/**
 * Classify a detected conflict for the audit snapshot: direct service-window
 * overlap, else a travel-time clash, else the preparation buffer.
 */
export const categorizeConflict = (eb: { planned_end_time: any; scheduled_at: any }, window: ServiceWindow): string => {
  const ebEnd = eb.planned_end_time ? new Date(eb.planned_end_time).getTime() : NaN;
  const ebStart = eb.scheduled_at ? new Date(eb.scheduled_at).getTime() : NaN;
  const startMs = window.serviceStartMs ?? (window.from.getTime() + window.guardMinutes * 60000);
  if (Number.isFinite(ebEnd) && ebEnd > startMs && Number.isFinite(ebStart) && ebStart < window.to.getTime()) {
    return 'BOOKING_OVERLAP';
  }
  // Not a direct service overlap: whichever guard side it falls on.
  if (Number.isFinite(ebEnd) && ebEnd > window.from.getTime() && ebEnd <= startMs) {
    return window.travelMinutes > 0 ? 'TRAVEL_CONFLICT' : 'PREP_BUFFER_CONFLICT';
  }
  if (Number.isFinite(ebStart) && ebStart >= window.to.getTime() && ebStart < window.to.getTime() + window.guardMinutes * 60000) {
    return 'TRAVEL_CONFLICT';
  }
  return 'SCHEDULE_CONFLICT';
};

/**
 * Read {lat,lng} from a GeoJSON Point coordinate array ([lng, lat]) — the shape
 * PostGIS ST_AsGeoJSON and the auth-service address batch both emit. Null when
 * absent or the sentinel (0,0).
 */
export const coordFromGeoJson = (arr: any): { lat: number; lng: number } | null => {
  if (!Array.isArray(arr) || arr.length < 2) return null;
  const lng = Number(arr[0]);
  const lat = Number(arr[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
};
