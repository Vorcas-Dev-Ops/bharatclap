/**
 * Spoken-length duration for a bookable job: 70 -> "1 hr 10 min", 45 -> "45 min",
 * 60 -> "1 hr". Returns "" for a missing or zero duration so a card can leave the
 * gap out instead of inventing a number.
 */
export const formatDuration = (mins?: number | string): string => {
  const total = Math.round(Number(mins || 0));
  if (!Number.isFinite(total) || total <= 0) return "";
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h && m) return `${h} hr ${m} min`;
  if (h) return `${h} hr`;
  return `${m} min`;
};
