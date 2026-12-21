import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { reapStaleComgatePayments } from "../_shared/comgate-payments.ts";
import { comgateCredentialsPresent, comgateDeps } from "../_shared/comgate-runtime.ts";
import { reapStaleSessions } from "../_shared/stripe-payments.ts";
import { stripeConfigured, stripeDeps, timingSafeEqual } from "../_shared/stripe-runtime.ts";

// Scheduled every 30-60 seconds (same scheduler secret as process-email-outbox). Closes the hosted payment
// sessions (Stripe Checkout Sessions, Comgate payments) whose reservation ended, so nobody can pay for seats
// we no longer hold. Each provider runs only when its own credentials exist, and one provider failing never
// stops the other. The function keeps its original name so the existing schedule is unchanged.
Deno.serve(async (request) => {
  if (request.method !== "POST") return methodNotAllowed();
  const secret = Deno.env.get("OUTBOX_WORKER_SECRET");
  const supplied = request.headers.get("x-outbox-worker-secret") ?? "";
  if (!secret || secret.length < 32 || !timingSafeEqual(supplied, secret)) {
    return apiError("UNAUTHORIZED", "Worker authentication failed.", 401);
  }

  const providers: Record<string, { examined: number; expired: number; finalized: number; failed: number }> = {};
  let failed = false;
  const run = async (name: string, work: () => Promise<{ examined: number; expired: number; finalized: number; failed: number }>) => {
    try {
      providers[name] = await work();
    } catch (error) {
      failed = true;
      console.error(JSON.stringify({ event: `${name}-reap-failed`, message: error instanceof Error ? error.message : "unknown" }));
    }
  };
  if (stripeConfigured()) await run("stripe", () => reapStaleSessions(stripeDeps()));
  if (comgateCredentialsPresent()) await run("comgate", () => reapStaleComgatePayments(comgateDeps()));

  if (failed) return apiError("INTERNAL_ERROR", "The reaper run failed.", 500);
  const total = Object.values(providers).reduce(
    (sum, item) => ({
      examined: sum.examined + item.examined, expired: sum.expired + item.expired,
      finalized: sum.finalized + item.finalized, failed: sum.failed + item.failed,
    }),
    { examined: 0, expired: 0, finalized: 0, failed: 0 },
  );
  console.log(JSON.stringify({ event: "payment-reap-finished", ...total, providers: Object.keys(providers) }));
  return json({ ...total, providers });
});
