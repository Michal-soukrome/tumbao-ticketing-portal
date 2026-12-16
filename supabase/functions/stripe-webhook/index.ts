import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { PaymentContractError } from "../_shared/payment-finalization.ts";
import { verifyStripeSignature } from "../_shared/stripe.ts";
import { handleStripeEvent, type StripeEvent } from "../_shared/stripe-payments.ts";
import { stripeDeps } from "../_shared/stripe-runtime.ts";

// Called by Stripe only. Answers:
//   400  signature missing/invalid/too old        (Stripe will not retry a forged request usefully)
//   200  anything that was handled or recorded    (including reconciliation and ignored events)
//   503  Stripe or the database was unavailable   (nothing was recorded: Stripe redelivers)
// The browser return from Checkout never reaches this function and never changes payment state.
Deno.serve(async (request) => {
  if (request.method !== "POST") return methodNotAllowed();

  const secrets = (Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (secrets.length === 0) {
    console.error(JSON.stringify({ event: "stripe-webhook-misconfigured" }));
    return apiError("NOT_CONFIGURED", "Webhook is not configured.", 503);
  }

  // The signature covers the exact bytes Stripe sent, so read the body as raw text and parse it afterwards.
  const rawBody = await request.text();
  const valid = await verifyStripeSignature(
    rawBody, request.headers.get("stripe-signature"), secrets, Math.floor(Date.now() / 1000),
  );
  if (!valid) return apiError("INVALID_SIGNATURE", "Signature verification failed.", 400);

  let event: StripeEvent;
  try {
    event = JSON.parse(rawBody) as StripeEvent;
  } catch {
    return apiError("VALIDATION_ERROR", "Malformed event.", 400);
  }

  try {
    const outcome = await handleStripeEvent(stripeDeps(), event);
    console.log(JSON.stringify({ event: "stripe-webhook-handled", type: event.type, id: event.id, action: outcome.action,
      detail: "result" in outcome ? { outcome: outcome.result.outcome, attention: outcome.result.needsAttention } : undefined }));
    return json({ received: true, action: outcome.action });
  } catch (error) {
    const contract = error instanceof PaymentContractError;
    console.error(JSON.stringify({
      event: "stripe-webhook-failed", type: event.type, id: event.id, contract,
      message: error instanceof Error ? error.message : "unknown",
    }));
    // A contract violation is a bug on our side; surface it loudly and let Stripe keep retrying.
    return apiError(contract ? "INTERNAL_ERROR" : "UNAVAILABLE", "Event could not be processed.", contract ? 500 : 503);
  }
});
