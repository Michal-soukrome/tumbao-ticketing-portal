// Google Tag Manager + GA4 data layer. Provider-independent: nothing here knows the payment provider.
//
// Nothing is loaded or sent unless ALL of these hold:
//   1. VITE_ANALYTICS_ENABLED=true (explicit opt-in, default off) and VITE_GTM_ID is set (GTM-XXXXXXX);
//   2. the app is not in test mode and the pre-launch gate is not active (sandbox/pre-launch traffic stays out);
//   3. the visitor granted consent (default: denied; the choice is kept in localStorage).
// Every public function swallows its own errors: analytics can never break a reservation or a payment.
// Only the parameters declared below are ever sent; see docs/ANALYTICS.md.

export type ConsentState = "granted" | "denied";
const CONSENT_KEY = "tumbao:analytics-consent";
export const CONSENT_EVENT = "tumbao:analytics-consent-changed";
export const CONSENT_SETTINGS_EVENT = "tumbao:open-consent-settings";
const PURCHASED_KEY = "tumbao:analytics-purchased";
const ONCE_PREFIX = "tumbao:analytics-once:";

type Primitive = string | number | boolean;
type DataLayerEntry = Record<string, unknown> | unknown[];
declare global { interface Window { dataLayer?: DataLayerEntry[] } }

export interface AnalyticsItem {
  item_id: string;
  item_name: string;
  item_category: string; // price category
  price: number; // CZK, major units
  quantity: 1;
}

// ---------------------------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------------------------
let released = false; // the app confirmed this is production traffic (gate off, not test mode)
let loaded = false;

const gtmId = () => {
  const id = (import.meta.env.VITE_GTM_ID as string | undefined)?.trim();
  return id && /^GTM-[A-Z0-9]{4,12}$/.test(id) ? id : null;
};
/** Explicit opt-in: a GTM id alone, or the pre-launch gate being off, never switches analytics on. */
export const analyticsConfigured = () => import.meta.env.VITE_ANALYTICS_ENABLED === "true" && gtmId() !== null;
/** Configured AND production traffic: the only situation in which a consent choice is meaningful. */
export const analyticsAvailable = () => released && analyticsConfigured();

export function getConsent(): ConsentState {
  try {
    return localStorage.getItem(CONSENT_KEY) === "granted" ? "granted" : "denied";
  } catch {
    return "denied";
  }
}
/** null = the visitor has not decided yet (analytics stays off). */
export function getConsentChoice(): ConsentState | null {
  try {
    const value = localStorage.getItem(CONSENT_KEY);
    return value === "granted" || value === "denied" ? value : null;
  } catch {
    return null;
  }
}
const active = () => released && analyticsConfigured() && getConsent() === "granted";

function push(entry: DataLayerEntry) {
  (window.dataLayer ??= []).push(entry);
}

// What GTM must use instead of its built-in Page URL / Referrer variables (see docs/ANALYTICS.md): the real URL carries
// the order id, query string and fragment; the referrer may be the payment provider's full URL.
function safeLocation() {
  const path = normalizePath(window.location.pathname);
  return path === null ? null : `${window.location.origin}${path}`;
}
function safeReferrer() {
  try { return document.referrer ? new URL(document.referrer).origin : ""; } catch { return ""; }
}

// Event metadata remembered per tab, so pages after a payment redirect (full reload) need no extra request.
const EVENT_KEY = "tumbao:analytics-event";
export function rememberEvent(id: string, name: string) {
  try { sessionStorage.setItem(EVENT_KEY, JSON.stringify({ id: id.slice(0, 64), name: name.slice(0, 80) })); } catch { /* ignore */ }
}
export function currentEvent(): { id: string; name: string } {
  try {
    const value = JSON.parse(sessionStorage.getItem(EVENT_KEY) ?? "null");
    if (value && typeof value.id === "string" && typeof value.name === "string") return { id: value.id, name: value.name };
  } catch { /* ignore */ }
  return { id: "unknown", name: "Tumbao" };
}
// GTM's consent API reads `arguments` objects pushed to the data layer, so it must be a real function call.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function gtag(..._args: unknown[]) {
  // eslint-disable-next-line prefer-rest-params
  (window.dataLayer ??= []).push(arguments as unknown as DataLayerEntry);
}

function loadGtm() {
  const id = gtmId();
  if (loaded || !id || !active()) return;
  loaded = true;
  window.dataLayer ??= [];
  // Consent Mode: everything denied by default, analytics storage granted because the visitor agreed.
  gtag("consent", "default", { ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied", analytics_storage: "denied", wait_for_update: 500 });
  gtag("consent", "update", { analytics_storage: "granted" });
  push({ "gtm.start": Date.now(), event: "gtm.js" });
  const script = document.createElement("script");
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(id)}`;
  document.head.appendChild(script);
}

/** Called once the app knows this is real traffic: the pre-launch gate is off and it is not test mode. */
export function releaseAnalytics() {
  try { released = true; loadGtm(); } catch { /* analytics must never break the app */ }
}

/** The consent banner / CMP calls this. Denying after granting stops all events and revokes GTM storage. */
export function setAnalyticsConsent(state: ConsentState) {
  try {
    localStorage.setItem(CONSENT_KEY, state);
    if (state === "granted") loadGtm();
    else if (loaded) gtag("consent", "update", { analytics_storage: "denied" });
    window.dispatchEvent(new Event(CONSENT_EVENT));
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------------------------------------------
// Sanitising: whitelist of keys, primitive values only, no free text from the user or from servers.
// ---------------------------------------------------------------------------------------------------------------
const ALLOWED_KEYS = new Set([
  "event_id", "price_category", "quantity", "value", "currency", "transaction_id", "payment_type",
  "error_code", "stage", "reason", "page_path", "items", "seat_count",
]);
const CODE = /^[A-Z][A-Z0-9_]{1,39}$/;
/** Server error codes only; anything else (messages, payloads) collapses to UNKNOWN. */
export const sanitizeErrorCode = (code: unknown) => (typeof code === "string" && CODE.test(code) ? code : "UNKNOWN");

function cleanItems(items: unknown): AnalyticsItem[] | undefined {
  if (!Array.isArray(items)) return undefined;
  return items.slice(0, 20).map((item) => ({
    item_id: String(item.item_id ?? "").slice(0, 64),
    item_name: String(item.item_name ?? "").slice(0, 80),
    item_category: String(item.item_category ?? "").slice(0, 40),
    price: Number(item.price) || 0,
    quantity: 1 as const,
  }));
}

export function sanitizeParams(params: Record<string, unknown>) {
  const out: Record<string, Primitive | AnalyticsItem[]> = {};
  for (const [key, value] of Object.entries(params)) {
    if (!ALLOWED_KEYS.has(key)) continue;
    if (key === "items") { const items = cleanItems(value); if (items) out.items = items; continue; }
    if (key === "error_code") { out.error_code = sanitizeErrorCode(value); continue; }
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string" && !value.includes("@")) out[key] = value.slice(0, 100);
  }
  return out;
}

/** Fire-and-forget event. No-op unless analytics is configured, released and consented. */
export function track(event: string, params: Record<string, unknown> = {}) {
  try {
    if (!active()) return;
    const page_location = safeLocation();
    if (page_location === null) return; // staff page: never reported
    const { items, ...rest } = sanitizeParams(params) as { items?: AnalyticsItem[] } & Record<string, Primitive>;
    const common = { page_location, page_referrer: safeReferrer() };
    if (items) push({ ecommerce: null }); // GA4 recommendation: clear the previous ecommerce object
    push(items ? { event, ...common, ...rest, ecommerce: { ...rest, items } } : { event, ...common, ...rest });
  } catch { /* analytics must never break the app */ }
}

// ---------------------------------------------------------------------------------------------------------------
// Typed events
// ---------------------------------------------------------------------------------------------------------------
const CURRENCY = "CZK";
const major = (minor: number) => Math.round(minor) / 100;

export interface SeatLike { id: string; priceCategory: string; priceMinor: number; currency: string }
export const toItems = (seats: SeatLike[], eventName: string): AnalyticsItem[] =>
  seats.map((seat) => ({ item_id: seat.id, item_name: eventName, item_category: seat.priceCategory, price: major(seat.priceMinor), quantity: 1 }));
const totalOf = (seats: SeatLike[]) => major(seats.reduce((sum, seat) => sum + seat.priceMinor, 0));

/** Runs the callback once per browser tab session for this key (reload-safe). */
function oncePerSession(key: string) {
  try {
    if (sessionStorage.getItem(ONCE_PREFIX + key)) return false;
    sessionStorage.setItem(ONCE_PREFIX + key, "1");
    return true;
  } catch { return true; }
}

export const trackViewItem = (eventId: string, eventName: string) => {
  rememberEvent(eventId, eventName);
  if (oncePerSession(`view_item:${eventId}`))
    track("view_item", { currency: CURRENCY, value: 0, items: [{ item_id: eventId, item_name: eventName, item_category: "event", price: 0, quantity: 1 }] });
};
export const trackSeatSelected = (eventId: string, seat: SeatLike, selectedCount: number) =>
  track("seat_selected", { event_id: eventId, price_category: seat.priceCategory, value: major(seat.priceMinor), currency: CURRENCY, seat_count: selectedCount });
export const trackSeatRemoved = (eventId: string, seat: SeatLike, selectedCount: number) =>
  track("seat_removed", { event_id: eventId, price_category: seat.priceCategory, value: major(seat.priceMinor), currency: CURRENCY, seat_count: selectedCount });
export const trackBeginCheckout = (eventId: string, eventName: string, seats: SeatLike[]) =>
  track("begin_checkout", { event_id: eventId, currency: CURRENCY, value: totalOf(seats), quantity: seats.length, items: toItems(seats, eventName) });
export const trackAddPaymentInfo = (eventId: string, eventName: string, seats: SeatLike[]) =>
  track("add_payment_info", { event_id: eventId, currency: CURRENCY, value: totalOf(seats), quantity: seats.length, payment_type: "hosted_redirect", items: toItems(seats, eventName) });
export const trackPaymentIncomplete = (orderKey: string) => {
  if (oncePerSession(`payment_incomplete:${orderKey}`)) track("payment_incomplete", {});
};
export const trackReservationCancelled = (reason: "customer_cancel" | "seat_change", quantity: number) =>
  track("reservation_cancelled", { reason, quantity });
export const trackReservationExpired = (orderKey: string, quantity: number) => {
  if (oncePerSession(`reservation_expired:${orderKey}`)) track("reservation_expired", { quantity });
};
export const trackReservationConflict = (eventId: string, quantity: number) =>
  track("reservation_conflict", { event_id: eventId, quantity, error_code: "SEAT_UNAVAILABLE" });
export const trackCheckoutError = (stage: "reserve" | "customer" | "payment", code: unknown) =>
  track("checkout_error", { stage, error_code: sanitizeErrorCode(code) });

/**
 * GA4 purchase. Call ONLY with an order the backend reports as PAID. transaction_id is the order number;
 * a localStorage ledger makes refreshes, navigation and re-opening the page fire it at most once per browser.
 */
export function trackPurchase(order: { orderNumber: string; totalMinor: number; seats: SeatLike[] }, eventId: string, eventName: string) {
  try {
    if (!active()) return; // not marked as sent: a later consent grant may still report it
    const ledger: string[] = JSON.parse(localStorage.getItem(PURCHASED_KEY) ?? "[]");
    if (ledger.includes(order.orderNumber)) return;
    localStorage.setItem(PURCHASED_KEY, JSON.stringify([...ledger.slice(-49), order.orderNumber]));
    track("purchase", {
      transaction_id: order.orderNumber, event_id: eventId, currency: CURRENCY, value: major(order.totalMinor),
      quantity: order.seats.length, items: toItems(order.seats, eventName),
    });
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------------------------------------------
// SPA page views. Order ids are access handles, so routes are reported as patterns; staff pages are never tracked.
// ---------------------------------------------------------------------------------------------------------------
export function normalizePath(pathname: string): string | null {
  if (pathname === "/sprava" || pathname.startsWith("/sprava/")) return null;
  if (/^\/pokladna\/[^/]+$/.test(pathname)) return "/pokladna/:orderId";
  if (/^\/objednavka\/[^/]+$/.test(pathname)) return "/objednavka/:orderId";
  return pathname.length > 100 ? pathname.slice(0, 100) : pathname;
}
export function trackPageView(pathname: string) {
  const path = normalizePath(pathname);
  if (path) track("page_view", { page_path: path });
}

/** Footer link: reopens the consent banner so the choice can be changed or withdrawn. */
export const openConsentSettings = () => window.dispatchEvent(new Event(CONSENT_SETTINGS_EVENT));

/** Test helper. */
export function resetAnalyticsForTests() { released = false; loaded = false; }
