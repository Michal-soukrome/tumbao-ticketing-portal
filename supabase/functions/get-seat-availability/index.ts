import { z } from "npm:zod@4";
import { preflight } from "../_shared/cors.ts";
import { apiError, json, methodNotAllowed } from "../_shared/http.ts";
import { requirePrelaunchAccess } from "../_shared/prelaunch.ts";
import { serviceClient } from "../_shared/supabase.ts";

const requestSchema = z.object({ event_id: z.uuid() });

Deno.serve(async (request) => {
  const optionsResponse = preflight(request);
  if (optionsResponse) return optionsResponse;
  if (request.method !== "POST") return methodNotAllowed();
  const prelaunchDenied = await requirePrelaunchAccess(request);
  if (prelaunchDenied) return prelaunchDenied;

  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success)
    return apiError("VALIDATION_ERROR", "Invalid event identifier.", 422);

  try {
    const { data, error } = await serviceClient().rpc(
      "get_public_seat_availability",
      { p_event_id: parsed.data.event_id },
    );
    if (error) throw error;
    if (!data)
      return apiError("EVENT_NOT_FOUND", "The event could not be found.", 404);
    return json(data);
  } catch (error) {
    console.error(JSON.stringify({
      event: "get-seat-availability-failed",
      message: error instanceof Error ? error.message : "unknown",
    }));
    return apiError(
      "INTERNAL_ERROR",
      "Seat availability is temporarily unavailable.",
      500,
    );
  }
});
