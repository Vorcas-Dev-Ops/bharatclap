/**
 * OTP delivery verdict for the UI.
 *
 * POST /api/users/send-otp answers 200 as soon as the challenge is stored, and
 * now also reports `delivery`: what the provider actually said about sending it.
 * MSG91 confirms a request before it attempts delivery, so `accepted` means
 * "queued"; `failed` means the request was refused and no code is on its way.
 *
 * Before that field existed, every one of these screens hardcoded
 * "OTP sent successfully!", which is exactly how an SMS outage stayed invisible:
 * the user sat on the code entry screen waiting for a message that had been
 * rejected several systems upstream. These screens now ask before promising.
 *
 * `delivery: 'pending'` deliberately counts as success here. It means our
 * observation window expired, not that the send failed — the outcome is recorded
 * on the challenge row when the provider answers, and the resend cooldown is the
 * user's own retry path.
 */

/** Returns the message to show when the provider refused to send, else null. */
export function otpDeliveryFailure(data: unknown): string | null {
  const delivery = (data as { delivery?: string } | null)?.delivery;
  if (delivery !== 'failed') return null;

  const message = (data as { message?: string } | null)?.message;
  return message || 'We could not deliver the OTP just now. Please try again in a moment.';
}
