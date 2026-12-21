# Google Tag Manager / GA4 analytics

Code: `src/analytics/analytics.ts` (one small module, no extra dependency). Tests: `tests/unit/analytics.test.ts`.

## When anything is sent

All of these must hold, otherwise nothing is loaded and nothing is pushed:

1. `VITE_ANALYTICS_ENABLED=true` **and** `VITE_GTM_ID=GTM-XXXXXXX` are set (build variables). The flag defaults to off; a GTM id
   alone, or switching the pre-launch gate off, never activates analytics. Without them the loader is removed from the bundle.
2. The traffic is production traffic: `VITE_TEST_MODE` is off **and the pre-launch gate is off** (`PRELAUNCH_PASSWORD`
   unset). While the gate is on, sandbox and pre-launch traffic is never reported. Switching the gate off at launch is
   what releases analytics; there is nothing else to flip.
3. The visitor granted consent. Default is **denied**; GTM is not even loaded before consent.
   The choice is stored in `localStorage` (`tumbao:analytics-consent`).

The first-party banner `src/components/analytics-consent-banner.tsx` asks in Czech ("Přijmout analytické cookies" /
"Odmítnout", equal prominence). It sits in the page flow (not a modal, not fixed), appears only when analytics is enabled
and this is production traffic, and the footer link "Nastavení analytických cookies" reopens it to change or withdraw the
choice. The privacy page has a matching section (draft wording; retention and non-EEA transfer details must be completed
before launch). The interface it uses: `setAnalyticsConsent`, `getConsent`, `getConsentChoice`, `openConsentSettings`.

GTM is started with Consent Mode defaults denied (`ad_storage`, `ad_user_data`, `ad_personalization`, `analytics_storage`);
granting consent updates only `analytics_storage`. Withdrawing consent stops all events and sends `analytics_storage: denied`.

## GTM / GA4 setup (required configuration)

The real URL contains the order id, may contain a query string (`?payment=incomplete`) and fragment, and the referrer can be
the payment provider's full URL. GTM/GA4 collect `page_location` / `page_referrer` automatically from the browser, so **the
container must be configured to use the sanitised values the app pushes with every event** (`page_location` = origin +
route pattern, `page_referrer` = origin only):

1. **GA4 Configuration / Google tag:** untick "Send a page view event when this configuration loads" (the app sends
   `page_view` itself). In *Fields to set* add `page_location` = `{{DLV - page_location}}` and `page_referrer` =
   `{{DLV - page_referrer}}` (Data Layer Variables of the same names). Apply the same fields to every GA4 Event tag
   (or use one shared Settings variable).
2. **Never use** the built-in variables *Page URL*, *Page Path*, *Page Hostname*, *Referrer*, *Click URL* or *History*
   triggers in any tag.
3. **GA4 property → Data stream → Enhanced measurement:** turn OFF *Page changes based on browser history events*,
   *Outbound clicks*, *Site search* and any other URL-based option (they read the real URL), and add `payment` to the
   "redact data" / unwanted query parameters list as a second line of defence.
4. One GA4 Event tag per event below (event name `{{Event}}`), reading `ecommerce` from the data layer for the
   ecommerce events (the app clears it before each ecommerce push). The `page_view` custom event is the page view.
5. Staff pages (`/sprava`, `/sprava/overeni`) are never reported by the app; do not add a tag that fires on them either.
6. Use GTM Preview with a test order and confirm in the data layer / GA4 DebugView that no event contains an order id,
   query string or fragment before publishing the container.

Order access tokens are never in a URL (they live in `sessionStorage`); the order id in the path is still treated as private.

## Events and parameters (currency is always CZK, `value` in major units)

| Event | When | Parameters |
| --- | --- | --- |
| `page_view` | route change | `page_path` (`/`, `/pokladna/:orderId`, `/objednavka/:orderId`, `/gdpr`) |

Every event also carries `page_location` and `page_referrer` (sanitised as above).

| `view_item` | map loaded, once per session. Also remembers the event id/name in the tab so later pages need no extra request | `ecommerce{currency, value, items[event]}` |
| `seat_selected`, `seat_removed` | seat toggled | `event_id`, `price_category`, `value`, `currency`, `seat_count` |
| `begin_checkout` | reservation created | `event_id`, `currency`, `value`, `quantity`, `items[]` |
| `add_payment_info` | customer continues to the hosted payment page | as above + `payment_type=hosted_redirect` |
| `purchase` | order page, **only when the backend reports PAID** | `transaction_id` (order number), `event_id`, `currency`, `value`, `quantity`, `items[]` |
| `payment_incomplete` | customer returned unpaid from the payment page, once per order per session | none |
| `reservation_cancelled` | confirmed cancel / seat change | `reason` (`customer_cancel`, `seat_change`), `quantity` |
| `reservation_expired` | hold ended without purchase, once per order | `quantity` |
| `reservation_conflict` | seats taken by someone else | `event_id`, `quantity`, `error_code=SEAT_UNAVAILABLE` |
| `checkout_error` | reservation or payment start failed | `stage` (`reserve`, `payment`), `error_code` (sanitised) |

`items[]`: `item_id` (seat id), `item_name` (event name), `item_category` (price category), `price`, `quantity=1`.

`purchase` de-duplication: a ledger of order numbers in `localStorage` (`tumbao:analytics-purchased`) means reloads,
navigation and re-opening the page fire it at most once per browser; `transaction_id` is the stable order number, so GA4
also de-duplicates on its side. A purchase seen before consent is not recorded as sent and is reported once consent exists.

## Never sent

Names, e-mail addresses, phone numbers, billing data, access tokens, QR codes/ticket codes, payment session references,
order ids and URL query strings/fragments (routes are patterns), raw error messages or payloads. Parameters are whitelisted in code; error text collapses
to a code (`UNKNOWN` if it is not an upper-case code). Analytics errors are swallowed and cannot affect reservations or payments.

## Comgate

Nothing in this module depends on the provider: `purchase` is driven by the order status the backend returns, so the
Comgate adapter needs no analytics change.
