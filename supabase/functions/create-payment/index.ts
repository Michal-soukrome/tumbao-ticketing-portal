import { z } from "npm:zod@4";
import { preflight } from "../_shared/cors.ts";
import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { loadOrder } from "../_shared/orders.ts";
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
};

// shortcut: only the intentional demo "fake pay" exists, no real provider yet;
// implement the provider flow per ARCHITECTURE.md §8 before go-live and unset DEMO_FAKE_PAYMENT.
Deno.serve(async (request) => {
  const optionsResponse = preflight(request);
  if (optionsResponse) return optionsResponse;
  if (request.method !== "POST") return methodNotAllowed();

  if (Deno.env.get("DEMO_FAKE_PAYMENT") !== "true")
    return apiError(
      "PAYMENT_NOT_CONFIGURED",
      "Online payments are not available yet.",
      503,
    );

  try {
    const parsed = requestSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success)
      return apiError("VALIDATION_ERROR", "The payment request is invalid.", 422);

    const tokenHash = await sha256(parsed.data.access_token);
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
