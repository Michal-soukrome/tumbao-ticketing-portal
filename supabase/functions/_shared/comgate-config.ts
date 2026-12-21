// Pure configuration rules for the Comgate adapter and for choosing the active payment provider.
// No Deno or Node API is used here, so the rules are unit-tested directly (tests/unit/comgate-config.test.ts).
//
// Edge Secrets (names only; values are set by the operator in Supabase, never in the repository):
//   PAYMENT_PROVIDER      comgate | stripe              explicit server-side selection
//   COMGATE_MERCHANT_ID   merchant (connection) id      digits
//   COMGATE_SECRET        connection secret             >= 16 characters
//   COMGATE_TEST_MODE     true (default) | false        absent or "true" => every payment is a simulation
//   COMGATE_ALLOW_LIVE    true                          must ALSO be "true" before test mode may be false
//   APP_BASE_URL          https://vstupenky.tumbao.cz

export type EnvReader = (name: string) => string | undefined;
export type ComgateMode = "test" | "live";

/** `payment_attempts.provider` slugs. Test and live attempts can never be mistaken for one another. */
export const COMGATE_LIVE_PROVIDER = "comgate";
export const COMGATE_TEST_PROVIDER = "comgate_test";
export const comgateProviderFor = (mode: ComgateMode) => (mode === "test" ? COMGATE_TEST_PROVIDER : COMGATE_LIVE_PROVIDER);

export class ConfigError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ConfigError";
  }
}

export interface ComgateConfig {
  merchantId: string;
  secret: string;
  mode: ComgateMode;
}

const value = (env: EnvReader, name: string) => (env(name) ?? "").trim();

/** Throws ConfigError (a code, never a value) on anything missing or invalid: fail closed. */
export function readComgateConfig(env: EnvReader): ComgateConfig {
  const merchantId = value(env, "COMGATE_MERCHANT_ID");
  if (!/^\d{3,12}$/.test(merchantId)) throw new ConfigError("COMGATE_MERCHANT_ID_INVALID");
  const secret = value(env, "COMGATE_SECRET");
  if (secret.length < 16 || /\s/.test(secret)) throw new ConfigError("COMGATE_SECRET_INVALID");

  const rawMode = value(env, "COMGATE_TEST_MODE").toLowerCase();
  let mode: ComgateMode;
  if (rawMode === "" || rawMode === "true") mode = "test"; // safe default
  else if (rawMode === "false") mode = "live";
  else throw new ConfigError("COMGATE_TEST_MODE_INVALID");
  // Live money must be a deliberate, two-part decision, never an accident of a missing or mistyped variable.
  if (mode === "live" && value(env, "COMGATE_ALLOW_LIVE") !== "true") throw new ConfigError("COMGATE_LIVE_NOT_ALLOWED");
  return { merchantId, secret, mode };
}

export function readAppBaseUrl(env: EnvReader): string {
  const baseUrl = value(env, "APP_BASE_URL").replace(/\/+$/, "");
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl);
  if (!local && !/^https:\/\/[^/\s]+$/.test(baseUrl)) throw new ConfigError("APP_BASE_URL_INVALID");
  return baseUrl;
}

export type ProviderSelection =
  | { kind: "comgate" | "stripe" | "demo" }
  | { kind: "unavailable"; reason: string };

/**
 * Which provider create-payment uses. Decided by the server only: nothing in the request can influence it.
 * With PAYMENT_PROVIDER set, exactly that provider must be fully configured (Comgate never needs Stripe
 * configuration and vice versa). Unset keeps the pre-Comgate behaviour: demo, or Stripe when a key exists.
 */
export function selectPaymentProvider(env: EnvReader): ProviderSelection {
  const demo = value(env, "DEMO_FAKE_PAYMENT") === "true";
  const stripe = value(env, "STRIPE_SECRET_KEY") !== "";
  const chosen = value(env, "PAYMENT_PROVIDER").toLowerCase();

  if (chosen === "") {
    if (demo && stripe) return { kind: "unavailable", reason: "DEMO_AND_STRIPE_BOTH_ENABLED" };
    if (demo) return { kind: "demo" };
    if (stripe) return { kind: "stripe" };
    return { kind: "unavailable", reason: "NO_PAYMENT_PROVIDER_CONFIGURED" };
  }
  if (chosen !== "comgate" && chosen !== "stripe") return { kind: "unavailable", reason: "PAYMENT_PROVIDER_INVALID" };
  // A real provider next to the demo "fake pay" (free tickets) is a misconfiguration: take no payment.
  if (demo) return { kind: "unavailable", reason: "DEMO_AND_REAL_PROVIDER_BOTH_ENABLED" };
  if (chosen === "stripe") {
    return stripe ? { kind: "stripe" } : { kind: "unavailable", reason: "STRIPE_NOT_CONFIGURED" };
  }
  try {
    readComgateConfig(env);
    readAppBaseUrl(env);
  } catch (error) {
    return { kind: "unavailable", reason: error instanceof ConfigError ? error.code : "COMGATE_CONFIG_INVALID" };
  }
  return { kind: "comgate" };
}

export function equalConstantTime(a: string, b: string) {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}
