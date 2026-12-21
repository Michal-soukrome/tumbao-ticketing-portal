import { z } from "npm:zod@4";
import { preflight } from "../_shared/cors.ts";
import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { selectPaymentProvider } from "../_shared/comgate-config.ts";
import { startComgatePayment } from "../_shared/comgate-payments.ts";
import { comgateDeps } from "../_shared/comgate-runtime.ts";
import { requirePrelaunchAccess } from "../_shared/prelaunch.ts";
import { loadOrder } from "../_shared/orders.ts";
import { startStripePayment } from "../_shared/stripe-payments.ts";
import { stripeDeps } from "../_shared/stripe-runtime.ts";
import { serviceClient, sha256 } from "../_shared/supabase.ts";

const requestSchema = z.object({
  order_id: z.uuid(),
  access_token: z.string().min(1),
});

const knownErrors: Record<string, [string, number, string]> = {
  ORDER_NOT_FOUND: ["ORDER_NOT_FOUND", 404, "The reservation could not be found."],
  ORDER_NOT_PAYABLE: ["ORDER_NOT_PAYABLE", 409, "This order is not payable."],
  CUSTOMER_REQUIRED: ["VALIDATION_ERROR", 422, "Customer details are required."],
  PAYMENT_RECONCILIATION_REQUIRED: [
    "PAYMENT_RECONCILIATION_REQUIRED",
    409,
    "The reserved inventory no longer matches this order.",
  ],
  // The database refuses demo payments unless public.app_flags.demo_payments is on.
  DEMO_PAYMENTS_DISABLED: ["PAYMENT_NOT_CONFIGURED", 503, "Online payments are not available yet."],
};

// Exactly one payment mode may be active, chosen by the server (PAYMENT_PROVIDER, see comgate-config.ts) and
// never by the request. Demo "fake pay" (free tickets) and a real provider configured at the same time is a
// misconfiguration, and the safe answer is to take no payment.
Deno.serve(async (request) => {
  const optionsResponse = preflight(request);
  if (optionsResponse) return optionsResponse;
  if (request.method !== "POST") return methodNotAllowed();
  const prelaunchDenied = await requirePrelaunchAccess(request);
  if (prelaunchDenied) return prelaunchDenied;

  const selection = selectPaymentProvider((name) => Deno.env.get(name));
  if (selection.kind === "unavailable") {
    console.error(JSON.stringify({ event: "create-payment-misconfigured", reason: selection.reason }));
    return apiError("PAYMENT_NOT_CONFIGURED", "Online payments are not available yet.", 503);
  }

  try {
    const parsed = requestSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success)
      return apiError("VALIDATION_ERROR", "The payment request is invalid.", 422);

    const tokenHash = await sha256(parsed.data.access_token);

    if (selection.kind === "comgate") {
      const result = await startComgatePayment(comgateDeps(), {
        orderId: parsed.data.order_id,
        accessTokenHash: tokenHash,
      });
      if (result.kind === "error") return apiError(result.code, result.message, result.status);
      return json({ kind: "redirect", url: result.url });
    }

    if (selection.kind === "stripe") {
      const result = await startStripePayment(stripeDeps(), {
        orderId: parsed.data.order_id,
        accessTokenHash: tokenHash,
      });
      if (result.kind === "error") return apiError(result.code, result.message, result.status);
      return json({ kind: "redirect", url: result.url });
    }

    const { error } = await serviceClient().rpc("demo_fake_pay", {
      p_order_id: parsed.data.order_id,
      p_access_token_hash: tokenHash,
    });
    if (error) {
      const known = Object.entries(knownErrors).find(([key]) =>
        error.message.includes(key),
      );
      if (known) return apiError(known[1][0], known[1][2], known[1][1]);
      throw error;
    }

    const order = await loadOrder(parsed.data.order_id, tokenHash);
    if (!order)
      return apiError("ORDER_NOT_FOUND", "The reservation could not be found.", 404);
    return json({ kind: "paid", order });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "create-payment-failed",
        message: error instanceof Error ? error.message : "unknown",
      }),
    );
    return apiError("INTERNAL_ERROR", "The payment could not be started.", 500);
  }
});
