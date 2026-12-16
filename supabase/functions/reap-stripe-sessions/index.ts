import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { reapStaleSessions } from "../_shared/stripe-payments.ts";
import { stripeDeps, timingSafeEqual } from "../_shared/stripe-runtime.ts";

// Scheduled every 30-60 seconds (same scheduler secret as process-email-outbox). Expires
// Stripe Checkout Sessions whose reservation ended, so nobody can pay for seats we no longer hold.
Deno.serve(async (request) => {
  if (request.method !== "POST") return methodNotAllowed();
  const secret = Deno.env.get("OUTBOX_WORKER_SECRET");
  const supplied = request.headers.get("x-outbox-worker-secret") ?? "";
  if (!secret || secret.length < 32 || !timingSafeEqual(supplied, secret)) {
    return apiError("UNAUTHORIZED", "Worker authentication failed.", 401);
  }
  try {
    const summary = await reapStaleSessions(stripeDeps());
    console.log(JSON.stringify({ event: "stripe-reap-finished", ...summary }));
    return json(summary);
  } catch (error) {
    console.error(JSON.stringify({ event: "stripe-reap-failed", message: error instanceof Error ? error.message : "unknown" }));
    return apiError("INTERNAL_ERROR", "The reaper run failed.", 500);
  }
});
