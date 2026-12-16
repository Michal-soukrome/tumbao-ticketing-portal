import { preflight } from "../_shared/cors.ts";
import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { requireStaff } from "../_shared/staff.ts";
import { serviceClient } from "../_shared/supabase.ts";

Deno.serve(async (request) => {
  const optionsResponse = preflight(request);
  if (optionsResponse) return optionsResponse;
  if (request.method !== "POST") return methodNotAllowed();

  try {
    const staff = await requireStaff(request, ["ADMIN"]);
    if ("response" in staff) return staff.response;

    const client = serviceClient();
    const count = async (query: PromiseLike<{ count: number | null; error: unknown }>) => {
      const { count, error } = await query;
      if (error) throw error;
      return count ?? 0;
    };
    const now = new Date().toISOString();
    const [activeSeats, soldSeats, heldSeats, paidOrders, pendingOrders, checkedIn, revenue] =
      await Promise.all([
        count(client.from("seats").select("id", { count: "exact", head: true }).eq("is_active", true)),
        count(client.from("seat_allocations").select("seat_id", { count: "exact", head: true }).eq("status", "SOLD")),
        count(client.from("seat_allocations").select("seat_id", { count: "exact", head: true }).eq("status", "HELD").gt("hold_expires_at", now)),
        count(client.from("orders").select("id", { count: "exact", head: true }).eq("status", "PAID")),
        count(client.from("orders").select("id", { count: "exact", head: true }).eq("status", "PENDING").gt("expires_at", now)),
        count(client.from("tickets").select("id", { count: "exact", head: true }).eq("status", "CHECKED_IN")),
        client.from("orders").select("total_minor, currency").eq("status", "PAID"),
      ]);
    if (revenue.error) throw revenue.error;

    return json({
      revenueMinor: revenue.data.reduce((sum, order) => sum + Number(order.total_minor), 0),
      currency: revenue.data[0]?.currency ?? "CZK",
      soldSeats,
      heldSeats,
      availableSeats: Math.max(activeSeats - soldSeats - heldSeats, 0),
      paidOrders,
      pendingOrders,
      checkedInTickets: checkedIn,
    });
  } catch (error) {
    console.error(JSON.stringify({ event: "get-admin-stats-failed", message: error instanceof Error ? error.message : "unknown" }));
    return apiError("INTERNAL_ERROR", "The statistics could not be loaded.", 500);
  }
});
