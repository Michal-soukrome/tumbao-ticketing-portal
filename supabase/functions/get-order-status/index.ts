import { z } from "npm:zod@4";
import { preflight } from "../_shared/cors.ts";
import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { requirePrelaunchAccess } from "../_shared/prelaunch.ts";
import { loadOrder } from "../_shared/orders.ts";
import { sha256 } from "../_shared/supabase.ts";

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
      return apiError("VALIDATION_ERROR", "Neplatný požadavek.", 422);

    const order = await loadOrder(
      parsed.data.order_id,
      await sha256(parsed.data.access_token),
    );
    if (!order)
      return apiError("ORDER_NOT_FOUND", "Objednávka nebyla nalezena.", 404);
    return json(order);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "get-order-status-failed",
        message: error instanceof Error ? error.message : "unknown",
      }),
    );
    return apiError("INTERNAL_ERROR", "Objednávku nelze načíst.", 500);
  }
});
