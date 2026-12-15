# Location tracking — service lifecycle

How the partner app's foreground location service behaves, and what to expect
on real devices.

## Configuration

| Setting | Value | Where |
|---|---|---|
| `android:foregroundServiceType` | `location` | `AndroidManifest.xml` |
| `android:stopWithTask` | `false` | `AndroidManifest.xml` |
| `ACCESS_BACKGROUND_LOCATION` | **not declared** | — |
| `FOREGROUND_SERVICE_LOCATION` | declared | `AndroidManifest.xml` |
| `allowWakeLock` / `allowWifiLock` | `true` | `main.dart` |

`stopWithTask="false"` is the default for an Android `<service>`, and it is set
explicitly here so the intent is visible rather than implied. It means: when the
user removes the app from the recents list, the service is **not** asked to stop.

> **Note:** `stopWithTask` is a manifest attribute, not a
> `ForegroundTaskOptions` field. There is no Dart-level equivalent in
> `flutter_foreground_task` v8.

## Expected behaviour

| User action | Service | Location updates |
|---|---|---|
| Home button / app backgrounded | keeps running | continue |
| Screen off | keeps running (wake lock) | continue |
| Another app in foreground | keeps running | continue |
| **Swipe away from recents** | **kept alive by `stopWithTask="false"`** | **continue** |
| Force stop from Settings | killed | stop |
| Reboot | not restarted (`autoRunOnBoot: false`) | stop until app opens |

## Verification status

**Not verified on physical hardware.** No Android devices were available in the
build environment, so the swipe-away row above is the *documented* behaviour of
`stopWithTask="false"` plus a foreground service, not an observed result.

### Manual test procedure

Run on at least two brands before relying on this in production:

1. Install the release APK (`build/app/outputs/flutter-apk/app-release.apk`).
2. Sign in as a partner, tap **Go Online**, accept the location permission.
3. Confirm the persistent "BharatClap Partner — Tracking your location" notification.
4. Watch the server: `SELECT live_location_updated_at FROM provider.providers WHERE id = '<id>';`
5. **Home button** → wait 60 s → confirm the timestamp keeps advancing.
6. **Swipe away from recents** → wait 60 s → confirm the timestamp keeps advancing
   and the notification is still present.
7. Record the result per device in the table below.

### Results

| Brand / model | Android | Home button | Swipe away | Notes |
|---|---|---|---|---|
| _untested_ | | | | |

## Known OEM caveats

`stopWithTask="false"` tells the *service* not to stop. It does not stop the
*OS* from killing the process. Several vendors add their own battery management
on top of AOSP, and a few of them ignore a running foreground service:

| Brand | Aggressive behaviour | Mitigation |
|---|---|---|
| Xiaomi / Redmi (MIUI, HyperOS) | Kills background services unless the app is allow-listed | Settings → Apps → BharatClap Partner → Battery → **Unrestricted**; enable Autostart |
| Samsung (One UI) | "Put app to sleep" / Deep sleep kills the process | Settings → Battery → Background usage limits → never sleeping apps → add the app |
| Realme / OPPO / OnePlus (ColorOS) | App-freeze and startup control | Settings → Battery → App battery management → allow background activity + allow auto-launch |
| Vivo / iQOO (OriginOS, FuntouchOS) | Background power consumption limit | Settings → Battery → High background power consumption → allow the app |
| Stock / Pixel | Honours `stopWithTask="false"` | none needed |

If a device fails the swipe-away test, the fix is an in-app prompt directing the
partner to the vendor's battery settings — **not** adding
`ACCESS_BACKGROUND_LOCATION`. That permission is deliberately excluded: a
foreground service with `foregroundServiceType="location"` already has what it
needs, and requesting "Allow all the time" would widen the privacy surface for
no functional gain on stock Android.

## Heartbeats and the busy-stale flag

A `gps: weak | off` heartbeat proves the **app** is alive, but it carries no
position, so it deliberately does not clear `tracking_stale`:

| Payload | `live_location_updated_at` | `last_active_at` | Clears `tracking_stale` |
|---|---|---|---|
| Real fix (any accuracy ≤ 100 m) | refreshed | refreshed | yes |
| Heartbeat, `gps: weak` (coarse fix) | **not** refreshed | refreshed | no |
| Heartbeat, `gps: off` (no fix) | **not** refreshed | refreshed | no |

The busy-stale sweep keys **only** on `live_location_updated_at`. So a partner on
a job who is alive but blind — in a basement, a tunnel, or with GPS disabled —
is flagged Stale and alerted after 3 minutes even though their app is
heartbeating every 30 s.

That is intentional: `tracking_stale` means *"we do not know where this partner
is"*, which is the thing an admin needs to act on. It does **not** mean *"the
app is dead"*. `last_active_at` stays fresh, so the partner is not treated as
offline or away.

If this proves too noisy in GPS dead zones, the narrow change is to make the
sweep require **both** columns to be stale, so a heartbeat suppresses the flag.
That is an alerting-semantics decision, not a bug fix — see the open question in
the handover notes.

## Tracking cleanup on terminal bookings

A completed, cancelled or rejected booking must not leave a live tracking room
behind, or a customer could keep watching a partner who no longer holds the job.
`cleanupBookingTrackingInternal(bookingId)` ends the room and evicts every socket
from `booking:<id>`. It is called from:

| Path | File |
|---|---|
| `PUT /:id/status` → completed / cancelled / rejected | `lifecycleController.ts` |
| `PUT /:id/cancel` (dedicated cancel endpoint) | `lifecycleController.ts` |
| Customer cancellation, Rule 1 and Rule 2 | `customerCancellationController.ts` |
| Payment collection → completed | `paymentCollectionController.ts` |
| Rejection-timeout cancel | `bookingTimeoutWorker.ts` |

The call is fire-and-forget and is **not** made when the transition is rejected
(400) or the version CAS fails (409) — in the CAS case the winning request
already ran the cleanup, so firing again would be a duplicate.

## Related thresholds

| Threshold | Value | Owner |
|---|---|---|
| Idle movement filter | 10 m | `location_tracking_service.dart` |
| Heartbeat interval | 30 s | `location_tracking_service.dart` |
| On-job cadence | every fix (1–2 s) | `location_tracking_service.dart` |
| Weak GPS accuracy | > 50 m | `location_tracking_service.dart` |
| Server max GPS age | 10 s | `locationRateLimiter.ts` |
| Server rate limit | 800 ms | `locationRateLimiter.ts` |
| Idle provider offline sweep | 90 s / 5 min | `locationCleanupCron.ts`, `reconciliationWorker.ts` |
| **Busy provider stale** | **3 min** | `busyProviderStaleCron.ts` |
