import { z } from "npm:zod@4";
import { preflight } from "../_shared/cors.ts";
import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { comgateCancellationAdapters } from "../_shared/comgate-runtime.ts";
import { requirePrelaunchAccess } from "../_shared/prelaunch.ts";
import { cancelOrderWithProviders } from "../_shared/order-cancellation.ts";
import { stripeCancellationAdapter } from "../_shared/stripe-payments.ts";
import { stripeConfigured, stripeDeps } from "../_shared/stripe-runtime.ts";
import { serviceClient, sha256 } from "../_shared/supabase.ts";

const requestSchema = z.object({
  order_id: z.uuid(),
  access_token: z.string().min(1),
});

Deno.serve(async (request) => {
  const optionsResponse = preflight(request);
  if (optionsResponse) return optionsResponse;
  if (request.method !== "POST") return methodNotAllowed();
  const prelaunchDenied = await requirePrelaunchAccess(request);
  if (prelaunchDenied) return prelaunchDenied;

  try {
    const parsed = requestSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success)
      return apiError(
        "VALIDATION_ERROR",
        "The reservation request is invalid.",
        422,
      );

    // Provider adapters by payment_attempts.provider ("comgate" and "comgate_test" are the two Comgate
    // modes). Each is registered whenever its own credentials exist, whichever provider is active now, so
    // historical attempts of an inactive provider can still be settled.
    const log = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry));
    const adapters = {
      ...(stripeConfigured() ? { stripe: stripeCancellationAdapter(stripeDeps()) } : {}),
      ...comgateCancellationAdapters(log),
    };
    const outcome = await cancelOrderWithProviders(
      serviceClient(),
      adapters,
      { orderId: parsed.data.order_id, accessTokenHash: await sha256(parsed.data.access_token) },
      log,
    );
    if (outcome.kind === "error") return apiError(outcome.code, outcome.message, outcome.status);

    return json({});
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "cancel-order-failed",
        message: error instanceof Error ? error.message : "unknown",
      }),
    );
    return apiError(
      "INTERNAL_ERROR",
      "The reservation could not be released.",
      500,
    );
  }
});
