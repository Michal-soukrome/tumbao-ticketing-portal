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

    // shortcut: newest 200 orders only, no pagination; add paging when volume needs it.
    const { data, error } = await serviceClient()
      .from("orders")
      .select(`id, order_number, status, customer_name, customer_email, total_minor, currency, created_at,
        order_seats(seats(section, row_label, seat_number)),
        tickets(ticket_code, status, seat_id, seats(section, row_label, seat_number))`)
      .order("created_at", { ascending: false })
      .limit(200);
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
