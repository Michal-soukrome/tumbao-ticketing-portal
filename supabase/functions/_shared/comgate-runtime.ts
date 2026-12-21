import { createComgateApi } from "./comgate.ts";
import {
  COMGATE_LIVE_PROVIDER, COMGATE_TEST_PROVIDER, type ComgateConfig, readAppBaseUrl, readComgateConfig,
} from "./comgate-config.ts";
import { comgateCancellationAdapter, type ComgateDeps } from "./comgate-payments.ts";
import type { CancellationAdapter } from "./order-cancellation.ts";
import { serviceClient } from "./supabase.ts";

const env = (name: string) => Deno.env.get(name);

/** True when any Comgate credential is present: used to decide whether Comgate payments must be settled. */
export function comgateCredentialsPresent() {
  return Boolean(env("COMGATE_MERCHANT_ID") && env("COMGATE_SECRET"));
}

/** Validated configuration; throws ConfigError (a code, never a value) when anything is missing or invalid. */
export function comgateConfig(): ComgateConfig {
  return readComgateConfig(env);
}

/** Builds the adapter's dependencies from Edge Function secrets, failing closed on bad configuration. */
export function comgateDeps(config: ComgateConfig = comgateConfig()): ComgateDeps {
  const db = serviceClient();
  return {
    db,
    comgate: createComgateApi({ merchantId: config.merchantId, secret: config.secret }),
    mode: config.mode,
    appBaseUrl: readAppBaseUrl(env),
    readCustomerName: async (orderId) => {
      const { data, error } = await db.from("orders").select("customer_name").eq("id", orderId).maybeSingle();
      if (error) throw new Error(error.message);
      const name = typeof data?.customer_name === "string" ? data.customer_name.trim() : "";
      return name || null;
    },
    log: (entry) => console.log(JSON.stringify(entry)),
  };
}

/**
 * Cancellation adapters for every Comgate attempt the database may hold. Empty (and logged) when the
 * configuration is unusable, in which case cancelling such an order answers "provider unavailable" and the
 * seats stay held: never a cancellation we could not settle at the provider.
 */
export function comgateCancellationAdapters(log: (entry: Record<string, unknown>) => void): Record<string, CancellationAdapter> {
  if (!comgateCredentialsPresent()) return {};
  try {
    const adapter = comgateCancellationAdapter(comgateDeps());
    return { [COMGATE_LIVE_PROVIDER]: adapter, [COMGATE_TEST_PROVIDER]: adapter };
  } catch (error) {
    log({ event: "comgate-config-invalid", reason: error instanceof Error ? error.message : "unknown" });
    return {};
  }
}
