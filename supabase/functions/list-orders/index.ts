import { z } from "npm:zod@4";
import { preflight } from "../_shared/cors.ts";
import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { requireStaff } from "../_shared/staff.ts";
import { serviceClient } from "../_shared/supabase.ts";

const requestSchema = z.object({
  search: z.string().trim().max(100).optional(),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(100).default(50),
});

Deno.serve(async (request) => {
  const optionsResponse = preflight(request);
  if (optionsResponse) return optionsResponse;
  if (request.method !== "POST") return methodNotAllowed();

  try {
    const staff = await requireStaff(request, ["ADMIN"]);
    if ("response" in staff) return staff.response;

    const parsed = requestSchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return apiError("INVALID_REQUEST", "The request is invalid.", 400);
    const { search, offset, limit } = parsed.data;

    const client = serviceClient();
    let query = client
      .from("orders")
      .select(`id, order_number, status, customer_name, customer_email, total_minor, currency, created_at,
        order_seats(seats(section, row_label, seat_number)),
        tickets(ticket_code, status, seat_id, seats(section, row_label, seat_number))`)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    // Strip characters that have meaning in PostgREST filters and LIKE patterns.
    const term = search?.replace(/[,()%*_\\]/g, " ").trim();
    if (term) {
      const { data: matched, error: ticketError } = await client
        .from("tickets")
        .select("order_id")
        .ilike("ticket_code", `%${term}%`)
        .limit(200);
      if (ticketError) throw ticketError;
      const ids = [...new Set((matched ?? []).map((row: any) => row.order_id))];
      const filters = ["order_number", "customer_name", "customer_email"].map(
        (column) => `${column}.ilike.%${term}%`,
      );
      if (ids.length > 0) filters.push(`id.in.(${ids.join(",")})`);
      query = query.or(filters.join(","));
    }
    const { data, error } = await query;
    if (error) throw error;

    return json(
      data.map((order: any) => ({
        id: order.id,
        orderNumber: order.order_number,
        status: order.status,
        customerName: order.customer_name ?? undefined,
        customerEmail: order.customer_email ?? undefined,
        totalMinor: Number(order.total_minor),
        currency: order.currency,
        seatLabels: order.order_seats.map(
          (item: any) => `${item.seats.section} ${item.seats.row_label}${item.seats.seat_number}`,
        ),
        createdAt: order.created_at,
        tickets: order.tickets.map((ticket: any) => ({
          ticketCode: ticket.ticket_code,
          status: ticket.status,
          seat: {
            id: ticket.seat_id,
            section: ticket.seats.section,
            rowLabel: ticket.seats.row_label,
            seatNumber: ticket.seats.seat_number,
          },
        })),
      })),
    );
  } catch (error) {
    console.error(JSON.stringify({ event: "list-orders-failed", message: error instanceof Error ? error.message : "unknown" }));
    return apiError("INTERNAL_ERROR", "The orders could not be loaded.", 500);
  }
});
