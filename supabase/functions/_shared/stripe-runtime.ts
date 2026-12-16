import { createStripeApi, DEFAULT_STRIPE_API_VERSION } from "./stripe.ts";
import type { PaymentDeps } from "./stripe-payments.ts";
import { serviceClient } from "./supabase.ts";

export function stripeConfigured() {
  return Boolean(Deno.env.get("STRIPE_SECRET_KEY"));
}

/** Builds the adapter's dependencies from Edge Function secrets, failing closed on bad config. */
export function stripeDeps(): PaymentDeps {
  const secretKey = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
  if (!/^(sk|rk)_(test|live)_/.test(secretKey)) throw new Error("STRIPE_SECRET_KEY_INVALID");
  // A live key must be a deliberate decision, never an accident of copying the wrong secret.
  if (secretKey.includes("_live_") && Deno.env.get("STRIPE_ALLOW_LIVE_KEYS") !== "true") {
    throw new Error("STRIPE_LIVE_KEY_NOT_ALLOWED");
  }
  const baseUrl = (Deno.env.get("APP_BASE_URL") ?? "").replace(/\/+$/, "");
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl);
  if (!local && !/^https:\/\/[^/\s]+$/.test(baseUrl)) throw new Error("APP_BASE_URL_INVALID");

  return {
    db: serviceClient(),
    stripe: createStripeApi({ secretKey, apiVersion: Deno.env.get("STRIPE_API_VERSION") || DEFAULT_STRIPE_API_VERSION }),
    appBaseUrl: baseUrl,
    log: (entry) => console.log(JSON.stringify(entry)),
  };
}

export function timingSafeEqual(a: string, b: string) {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}
