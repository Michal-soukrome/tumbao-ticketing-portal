import { z } from "npm:zod@4";
import { preflight } from "../_shared/cors.ts";
import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { requireStaff } from "../_shared/staff.ts";
import { serviceClient } from "../_shared/supabase.ts";

const requestSchema = z.object({ token_or_code: z.string().trim().min(1).max(200) });

const columns = "id, ticket_code, qr_token, status, checked_in_at, seat_id, seats(section, row_label, seat_number)";

const toDto = (ticket: any) => ({
  id: ticket.id,
  ticketCode: ticket.ticket_code,
  qrToken: ticket.qr_token,
  status: ticket.status,
  checkedInAt: ticket.checked_in_at ?? undefined,
  seat: {
    id: ticket.seat_id,
    section: ticket.seats.section,
    rowLabel: ticket.seats.row_label,
    seatNumber: ticket.seats.seat_number,
  },
});

Deno.serve(async (request) => {
  const optionsResponse = preflight(request);
  if (optionsResponse) return optionsResponse;
  if (request.method !== "POST") return methodNotAllowed();

  try {
    const staff = await requireStaff(request, ["ADMIN", "SCANNER"]);
    if ("response" in staff) return staff.response;

    const parsed = requestSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return apiError("VALIDATION_ERROR", "The ticket code is invalid.", 422);

    const client = serviceClient();
    const value = parsed.data.token_or_code;
    // Two exact lookups rather than an .or() filter string, so the input is never parsed as filter syntax.
    const byToken = await client.from("tickets").select(columns).eq("qr_token", value).maybeSingle();
    if (byToken.error) throw byToken.error;
    const byCode = byToken.data
      ? byToken
      : await client.from("tickets").select(columns).eq("ticket_code", value.toUpperCase()).maybeSingle();
    if (byCode.error) throw byCode.error;
    const ticket = byCode.data;
    if (!ticket) return json({ result: "INVALID" });
    if (ticket.status === "VOID") return json({ result: "VOID", ticket: toDto(ticket) });
    if (ticket.status === "CHECKED_IN") return json({ result: "ALREADY_USED", ticket: toDto(ticket) });

    // The status filter makes a concurrent double scan check in only once.
    const { data: updated, error: updateError } = await client
      .from("tickets")
      .update({ status: "CHECKED_IN", checked_in_at: new Date().toISOString(), checked_in_by: staff.userId })
      .eq("id", ticket.id)
      .eq("status", "VALID")
      .select(columns)
      .maybeSingle();
    if (updateError) throw updateError;
    if (!updated) {
      const { data: current, error: reloadError } = await client.from("tickets").select(columns).eq("id", ticket.id).single();
      if (reloadError) throw reloadError;
      return json({ result: current.status === "VOID" ? "VOID" : "ALREADY_USED", ticket: toDto(current) });
    }
    return json({ result: "CHECKED_IN", ticket: toDto(updated) });
  } catch (error) {
    console.error(JSON.stringify({ event: "checkin-ticket-failed", message: error instanceof Error ? error.message : "unknown" }));
    return apiError("INTERNAL_ERROR", "The ticket could not be checked.", 500);
  }
});
