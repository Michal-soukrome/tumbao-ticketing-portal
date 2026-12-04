# Production readiness checklist

This is a release checklist, not a statement that the items are implemented.
The local demo does not share data across devices and must not be used for real
sales or admission. See [backend topology](./BACKEND.md),
[sales requirements](./SALES_REQUIREMENTS.md), and the
[architecture](./ARCHITECTURE.md) for the intended design.

## Organizer decisions

- [ ] Approve the authoritative venue map, seats, prices, reserved seats, and
      seats excluded from sale.
- [ ] Confirm payment provider, contract, fees, refunds, accounting references,
      and who pays transaction fees.
- [ ] Assign owners for deployment, support, payment reconciliation, and gate
      operations; agree launch and incident escalation procedures.
- [ ] Complete and obtain legal review of the draft privacy page: controller's
      legal identity and address, purposes and legal bases, actual recipients,
      international transfers and safeguards, retention periods, and rights.
      Approve customer terms and support contact details before sales open.

## Production backend and payment

- [ ] Create separate staging and production Supabase projects; review and apply
      migrations and the approved seat data.
- [ ] Implement and deploy all customer and staff APIs used by the frontend.
      The repository contains `get-seat-map`, `get-seat-availability`,
      `reserve-seats`, `update-order-customer`, `get-order-status`,
      `cancel-order`, `get-admin-stats`, `list-orders`, `checkin-ticket` and a
      `create-payment` that is currently **demo fake pay only**.
- [ ] Remove the demo payment path: replace `create-payment` with the real
      provider flow, drop `demo_fake_pay()`, unset `DEMO_FAKE_PAYMENT` and
      `VITE_DEMO_PAYMENT`, and purge demo orders. Follow
      [DEMO_DEPLOYMENT.md](./DEMO_DEPLOYMENT.md).
- [ ] Implement payment creation and verified provider webhooks. Finalize
      payment, inventory, and ticket issuance atomically and idempotently.
- [ ] Handle failed, duplicated, delayed, and late payments, including
      reconciliation and refunds without taking a seat from another order.
- [ ] Implement provider-confirmed ticket-level refund finalization and
      reconciliation, including refunds initiated in the provider dashboard.
      Keep refunded seats unavailable for manual review and require manual
      review for tickets already checked in. `refund_tickets` records the
      intended ticket mapping only; it does not refund or void anything.
- [ ] Implement ticket delivery and authorized resends without changing
      existing ticket credentials. Connect and test the
      [confirmation email template](./EMAIL_TEMPLATES.md).
- [ ] Verify accounting exports include the agreed order reference or variable
      symbol.

## Tickets and check-in

- [ ] Generate a unique, cryptographically random manual code and QR token for
      every production ticket on the backend. Enforce uniqueness in the
      database; do not use sequential or demo codes for real tickets.
- [ ] Treat both codes as admission credentials: restrict access to authorized
      staff, avoid logging them, and protect any exported lists.
- [ ] Implement authenticated, role-restricted staff access and a staff order
      view showing each ticket's manual code, seat, and current status. The
      current production order API does not provide these ticket details.
- [ ] Implement server-side check-in by QR token **or** manual code, including
      rate limits and an atomic single-use transition. Show distinct results
      for valid, already-used, void, and unknown tickets.
- [ ] Test simultaneous attempts on the same ticket from different devices:
      exactly one may succeed.
- [ ] Establish a procedure for previously issued predictable codes before
      launch; do not silently invalidate or replace tickets already delivered
      to customers.

## Gate operations and fallback

- [ ] Use HTTPS with a trusted certificate on staff devices and test camera
      permissions, rear-camera scanning, screen brightness, and manual entry on
      actual phones and printed tickets.
- [ ] Test check-in with different devices using the same production backend;
      check network coverage and provide a backup connection and power.
- [ ] Train staff to enter the ticket code beneath the QR when the camera
      fails, and to check the returned status before admission.
- [ ] Approve an outage procedure before the event. Prepare a protected,
      up-to-date ticket-code/seat/status list, designate who controls it, and
      record every admitted ticket. Coordinate gates so a ticket cannot be
      accepted twice; stop concurrent online check-in or explicitly coordinate
      it with the list. Reconcile recorded entries after service returns.
- [ ] Restrict, account for, and securely destroy any printed or downloaded
      lists after reconciliation. An offline list is not currently implemented;
      stale or independently marked copies cannot guarantee single-use entry.
- [ ] Rehearse camera failure, internet failure, duplicate tickets, and
      escalation of disputed entries.

## Security, deployment, and verification

- [ ] Review RLS, privileged functions, staff roles, and authentication; ensure
      service-role and payment secrets never reach the browser or source code.
- [ ] Configure production secrets, allowed origins, HTTPS, monitoring, alerts,
      backups, and a tested restore procedure.
- [ ] Build with `VITE_TEST_MODE` disabled; verify demo access and simulated
      payments cannot be used in production (`DEMO_FAKE_PAYMENT` unset,
      `demo_fake_pay()` dropped, no demo banner).
- [ ] Replace the dummy staff account with named accounts, strong passwords and
      MFA; confirm sign-in rate limits.
- [ ] Run lint, unit, end-to-end, database, and concurrency tests. Exercise real
      payment-provider sandbox callbacks and failure cases in staging.
- [ ] Load-test seat-map availability polling and competing reservations with
      at least the expected peak number of simultaneous shoppers. Monitor
      database load, function calls, egress, errors, and reservation latency.
      Twenty open maps polling every five seconds generate about 14,400
      availability calls per hour, excluding other requests and retries.
- [ ] Run a complete staging rehearsal: purchase, payment, delivery, admin
      lookup, QR scan, manual check-in, repeat check-in, and outage recovery.
- [ ] Record explicit organizer and technical-owner approval before opening
      sales and again before doors open.
