<!-- DOC:QUICK -->
@title BharatClap — Quick Overview
@subtitle Opening slide-handout for the QA walkthrough
@version Evidence snapshot: 2026-11-26

# Stack (one line each)

- **Apps:** Flutter — `customerapp` (customers), `serviceapp` (providers).
- **Web + Admin:** Next.js 16 / React 19 / TypeScript 5.4, Node 22.
- **Backend:** 10 Express-5 TypeScript microservices behind one API gateway.
- **Data:** single PostgreSQL (per-domain schemas) + shared Redis; BullMQ queues.
- **Money:** Razorpay (capture) + RazorpayX (bank verify, payouts). MSG91 OTP,
  Google Maps, Firebase push, Cloudinary images, Exotel call masking.
- **Packaging:** Docker + docker-compose.

# Architecture

```mermaid
flowchart LR
  C[Customer/Provider apps + Web] --> GW[Gateway :5000]
  GW --> S[auth·catalog·provider·booking·payment·notification·refund·admin·masking]
  S --> DB[(Postgres, shared)]
  S --> R[(Redis)]
  S --> TP[Razorpay / RazorpayX · MSG91 · Maps · FCM]
```

# Who does what

| Role | Job |
|---|---|
| Customer | browse → book → pay online/COD → start/end OTP → rate |
| Provider | onboard (KYC + bank + face) → accept jobs → run job → earn → payout |
| Admin | approve providers, dispatch, catalog/fees, refunds, settlements |

Roles in code: **customer, provider, admin** (+ super/operations/finance/support
admin). "Partner"/"professional" are **not** separate roles.

# Main flows

1. **Auth** — 6-digit OTP (5 min), login → JWT, refresh rotates.
2. **Onboarding** — KYC → penny-drop bank verify (max **3** tries: 30 m / 2 h /
   12 h, then manual attention) → admin approve.
3. **Booking** — cart → slot → service-area → pay (online needs `Captured`) →
   dispatch (offer **30 min** timeout).
4. **Job** — on_the_way → arrived → start OTP → in progress → end OTP →
   completed (amendments are version-CAS; financial snapshots immutable).
5. **Money** — settlement (hold **3 d**) → payout **gated on verified bank**;
   first hold notifies provider once; refunds via Razorpay; hash-chained wallets.

# Top risk areas (test these first)

| Area | Why it bites | What to check |
|---|---|---|
| **Payout gate** | new bank-verification ladder + hold notify | verified vs FAILED/UNDER_REVIEW; one notify only; re-entry clears hold |
| **Money math** | commission/GST/TDS/TCS; silent `15%`/`49` fallbacks | signed `payable_amount` equals settlement base |
| **Concurrency** | dispatch + amendments + slots | SKIP LOCKED / advisory locks / version CAS |
| **Webhooks** | signature on raw body; dedup | replay a capture & a fund-account event |
| **Migrations on dev** | 045/050 checksum mismatch blocks runner | dev also missing masking FK — pending fix |

> Built-but-shadow-only: admin **fee-rule** edits don't change live money yet.
> Uncertain completeness: **recurring plans**. Not wired: **circuit breaker**.
