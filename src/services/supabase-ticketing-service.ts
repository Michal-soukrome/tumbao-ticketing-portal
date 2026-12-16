import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { AppError, type AppErrorShape } from "../domain/models";
import { clearPrelaunchToken, getPrelaunchToken } from "../app/prelaunch";
import type { ServiceRuntime, TicketingService } from "./ticketing-service";

function requiredEnv(name: "VITE_SUPABASE_URL" | "VITE_SUPABASE_ANON_KEY") {
  const value = import.meta.env[name];
  if (!value)
    throw new Error(`${name} is required when VITE_TEST_MODE is not true.`);
  return value;
}

class SupabaseTicketingService implements TicketingService {
  private readonly anonymousSessionToken: string;

  constructor(private readonly client: SupabaseClient) {
    const storageKey = "tumbao:anonymous-session";
    const existing = localStorage.getItem(storageKey);
    this.anonymousSessionToken = existing ?? crypto.randomUUID();
    if (!existing) localStorage.setItem(storageKey, this.anonymousSessionToken);
  }

  private async invoke<T>(
    functionName: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const { data, error } = await this.client.functions.invoke(functionName, {
      body,
      headers: {
        "x-session-token": this.anonymousSessionToken,
        ...(getPrelaunchToken() ? { "x-prelaunch-token": getPrelaunchToken()! } : {}),
      },
    });
    if (error) {
      let apiError: AppErrorShape | undefined;
      try {
        apiError = (await error.context?.json()) as AppErrorShape;
      } catch {
        // Supabase can return a transport error without a JSON response.
      }
      if (apiError?.code === "PRELAUNCH_REQUIRED") {
        // Token expired or the gate was switched on: back to the password screen.
        clearPrelaunchToken();
        window.location.reload();
      }
      throw new AppError(
        apiError?.code ?? "REQUEST_FAILED",
        apiError?.message ?? error.message,
        apiError?.seatIds,
      );
    }
    return data as T;
  }

  getSeatMap: TicketingService["getSeatMap"] = () =>
    this.invoke("get-seat-map");
  getSeatAvailability: TicketingService["getSeatAvailability"] = (eventId) =>
    this.invoke("get-seat-availability", { event_id: eventId });
  reserveSeats: TicketingService["reserveSeats"] = (
    eventId,
    seatIds,
    continuation,
  ) =>
    this.invoke("reserve-seats", {
      event_id: eventId,
      seat_ids: seatIds,
      previous_order_id: continuation?.orderId ?? null,
      previous_access_token: continuation?.accessToken ?? null,
    });
  updateCustomer: TicketingService["updateCustomer"] = (
    credentials,
    customer,
  ) =>
    this.invoke("update-order-customer", {
      order_id: credentials.orderId,
      access_token: credentials.accessToken,
      customer,
    });
  getOrder: TicketingService["getOrder"] = (credentials) =>
    this.invoke("get-order-status", {
      order_id: credentials.orderId,
      access_token: credentials.accessToken,
    });
  cancelOrder: TicketingService["cancelOrder"] = (credentials) =>
    this.invoke("cancel-order", {
      order_id: credentials.orderId,
      access_token: credentials.accessToken,
    });
  startPayment: TicketingService["startPayment"] = (credentials) =>
    this.invoke("create-payment", {
      order_id: credentials.orderId,
      access_token: credentials.accessToken,
    });
  getAdminStats: TicketingService["getAdminStats"] = () =>
    this.invoke("get-admin-stats");
  listOrders: TicketingService["listOrders"] = (options) =>
    this.invoke("list-orders", { ...options });
  checkinTicket: TicketingService["checkinTicket"] = (tokenOrCode) =>
    this.invoke("checkin-ticket", { token_or_code: tokenOrCode });

  subscribeToSeatChanges(onChange: () => void) {
    const channel = this.client
      .channel("public:seat-state")
      .on("broadcast", { event: "seat-state-changed" }, onChange)
      .subscribe();
    return () => void this.client.removeChannel(channel);
  }
}

export function createSupabaseRuntime(): ServiceRuntime {
  const supabase = createClient(
    requiredEnv("VITE_SUPABASE_URL"),
    requiredEnv("VITE_SUPABASE_ANON_KEY"),
    {
      auth: { persistSession: true, autoRefreshToken: true },
    },
  );
  return {
    service: new SupabaseTicketingService(supabase),
    testMode: false,
    staffAuth: {
      hasSession: async () =>
        !!(await supabase.auth.getSession()).data.session,
      signIn: async (email, password) => {
        const { error } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (error) throw new AppError("LOGIN_FAILED", error.message);
      },
      signOut: async () => void (await supabase.auth.signOut()),
    },
  };
}
