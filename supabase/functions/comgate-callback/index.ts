import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { handleComgatePush } from "../_shared/comgate-payments.ts";
import { comgateConfig, comgateDeps } from "../_shared/comgate-runtime.ts";
import { PaymentContractError } from "../_shared/payment-finalization.ts";

// Called by Comgate only ("URL pro předání výsledku platby"). It is deliberately NOT behind the prelaunch
// password: Comgate cannot supply it. Authentication is Comgate's own: the merchant id and secret in the body,
// compared in constant time; after that the transaction is re-read from Comgate and only that answer is used.
// Answers (any 2xx is the documented acknowledgment; anything else makes Comgate retry, up to 1000 times):
//   400  body unreadable, or merchant/secret/transaction id invalid  (a forged request is not worth retrying)
//   200  anything handled or recorded, including ignored and reconciliation cases
//   503  Comgate or the database was unavailable                     (nothing was recorded: Comgate retries)
// The browser return from the hosted page never reaches this function and never changes payment state.
const MAX_BODY_BYTES = 32 * 1024;

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // The classic HTTP POST protocol sends application/x-www-form-urlencoded.
    return text.includes("=") ? Object.fromEntries(new URLSearchParams(text)) : null;
  }
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return methodNotAllowed();

  let config;
  try {
    config = comgateConfig();
  } catch (error) {
    console.error(JSON.stringify({ event: "comgate-callback-misconfigured", reason: error instanceof Error ? error.message : "unknown" }));
    return apiError("NOT_CONFIGURED", "Callback is not configured.", 503);
  }

  // Never log the body: it contains the merchant secret and payer data.
  const body = await readBody(request);
  if (!body) return apiError("VALIDATION_ERROR", "Malformed notification.", 400);

  const transId = typeof body.transId === "string" ? body.transId.slice(0, 32) : undefined;
  try {
    const outcome = await handleComgatePush(comgateDeps(config), { merchantId: config.merchantId, secret: config.secret }, body);
    if (outcome.action === "rejected") {
      console.error(JSON.stringify({ event: "comgate-callback-rejected", reason: outcome.reason }));
      return apiError("INVALID_NOTIFICATION", "Notification could not be verified.", 400);
    }
    console.log(JSON.stringify({
      event: "comgate-callback-handled", transId, action: outcome.action,
      detail: outcome.action === "finalized" ? { outcome: outcome.result.outcome, attention: outcome.result.needsAttention } : undefined,
    }));
    return json({ received: true, action: outcome.action });
  } catch (error) {
    const contract = error instanceof PaymentContractError;
    console.error(JSON.stringify({
      event: "comgate-callback-failed", transId, contract, message: error instanceof Error ? error.message : "unknown",
    }));
    // A contract violation is a bug on our side; surface it loudly and let Comgate keep retrying.
    return apiError(contract ? "INTERNAL_ERROR" : "UNAVAILABLE", "Notification could not be processed.", contract ? 500 : 503);
  }
});
