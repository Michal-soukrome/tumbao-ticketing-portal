import { z } from "npm:zod@4";
import { preflight } from "../_shared/cors.ts";
import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { requirePrelaunchAccess } from "../_shared/prelaunch.ts";
import { loadOrder } from "../_shared/orders.ts";
import { serviceClient, sha256 } from "../_shared/supabase.ts";

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => value || null);

const requestSchema = z.object({
  order_id: z.uuid(),
  access_token: z.string().min(1),
  customer: z.object({
    name: z.string().trim().min(1).max(200),
    email: z.email().max(254),
    phone: optionalText(50),
    billingCompany: optionalText(200),
    billingTaxId: optionalText(50),
  }),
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
      return apiError("VALIDATION_ERROR", "Neplatné údaje zákazníka.", 422);

    const { order_id, access_token, customer } = parsed.data;
    const tokenHash = await sha256(access_token);

    // Only a live PENDING order owned by this token can be edited.
    const { data, error } = await serviceClient()
      .from("orders")
      .update({
        customer_name: customer.name,
        customer_email: customer.email,
        customer_phone: customer.phone,
        billing_company: customer.billingCompany,
        billing_tax_id: customer.billingTaxId,
      })
      .eq("id", order_id)
      .eq("access_token_hash", tokenHash)
      .eq("status", "PENDING")
      .gt("expires_at", new Date().toISOString())
      .select("id");
    if (error) throw error;
    if (!data?.length) {
      const existing = await loadOrder(order_id, tokenHash);
      return existing
        ? apiError(
            "ORDER_NOT_EDITABLE",
            "Tuto objednávku již nelze upravit.",
            409,
          )
        : apiError("ORDER_NOT_FOUND", "Objednávka nebyla nalezena.", 404);
    }

    return json(await loadOrder(order_id, tokenHash));
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "update-order-customer-failed",
        message: error instanceof Error ? error.message : "unknown",
      }),
    );
    return apiError("INTERNAL_ERROR", "Údaje nelze uložit.", 500);
  }
});
