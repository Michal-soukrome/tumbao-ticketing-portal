# Ticket sales requirements and commercial notes

Updated 2 December 2026. This document records the organizer's requests and
the Comgate offer shared by email. Commercial terms below are user-provided
and have not been independently confirmed with Comgate.

## Organizer requirements

- Sell assigned seats for Galavečer Tumbao 2027, with seat prices split into
  the organizer's color-coded categories.
- Keep organizer-reserved seats visible on the map in gray and unavailable for
  purchase.
- Do not offer seats with no usable view to customers. The supplied seat list
  must identify these separately from organizer-reserved seats.
- Let customers select and buy seats online.
- Issue one QR ticket per purchased seat. Staff should be able to scan tickets
  on a phone, with a manual ticket-code fallback, and reject repeat check-ins.
- Make each payment/order easy to match in accounting using an order reference
  or variable symbol (VS).
- Confirm the payment-processing fee and whether the ticketing service itself
  adds any fee.

## Comgate offer received

The email states: “Získejte platební bránu se zvýhodněnou sazbou celkového
transakčního poplatku pouze 0,6 % + 0 Kč za platbu. A to na první 3 měsíce a
do celkového objemu 1 000 000 Kč zpracovaných plateb.”

At that rate, processing CZK 1,000,000 would incur up to CZK 6,000 in
transaction fees. For comparison, a 1% fee on the same volume would be
CZK 10,000, a difference of CZK 4,000. This comparison excludes any fixed,
monthly, refund, chargeback, or other fees.

The comparison rate comes from Comgate's published 2026 Easy CZK price list:
1% + CZK 0 for eligible consumer cards issued in the EU. The list says the
published prices are guaranteed through 31 December 2026; it is not a quote
for this event's 2027 sales.

The email does not say whether the promotion ends after three months or after
the first CZK 1,000,000 of processed payments, which payment methods qualify,
what rate applies afterward, or whether any monthly/service fees remain.
Confirm these points in writing before accepting the offer.

As a second public comparison, GoPay's fee schedule effective 1 November 2026
lists card rates that vary by card type (approximately 1.76–2.15% + CZK 3)
and a CZK 190 monthly fee when monthly volume is below CZK 50,000. Confirm
the applicable card categories and 2027 rates with the provider.

For accounting, Comgate's API has a client-side payment reference (`refId`)
and a payment variable symbol; confirm both are present in the exports used by
the organizer. GoPay's business-account statement offers order ID/variable
symbol fields. A provider transaction export may be more useful than relying
only on the bank statement.

Public sources checked on 2 December 2026:

- [Comgate Easy CZK price list (PDF)](https://www.comgate.eu/files/comgate-eczk26pbcz.pdf)
- [GoPay fee schedule effective 1 November 2026](https://help.gopay.com/cs/articles/16847176-sazebnik-poplatku-platebni-brany-gopay-ucinnost-od-1-11-2026)
- [Comgate payment API](https://apidoc.comgate.cz/en/api/post/)
- [GoPay business-account statement fields](https://help.gopay.com/en/articles/16846930-how-do-i-set-up-the-statement-of-movements-from-the-gopay-business-account)

## Current implementation boundary

- The repository contains a local demo for the seat map, seat holds, simulated
  checkout, QR tickets, and a mobile-camera/manual scanner. This is not a
  production payment or staff check-in integration.
- The database supports hiding inactive seats, but it does not yet distinguish
  visible organizer-reserved seats from other unavailable seats.
- The seat geometry and prices are provisional. The actual venue map, seat
  list, color/category mapping, and prices have not been supplied in the
  repository.
- Production payment creation, verified provider callbacks, staff
  authentication, and production check-in endpoints remain unfinished.
- No ticketing-service fee has been specified in the project.

## Inputs needed before production changes

1. The authoritative seat list and map, including each seat's section, row,
   number, coordinates, price category, and whether it is organizer-reserved
   or should be hidden from public sale.
2. The signed Comgate terms: promotion limits and end condition, post-promo
   tariff, eligible payment methods, and all other fees.
3. Confirmation of the order-reference/VS fields available in the payment
   creation API and accounting exports.
4. A decision on whether transaction fees are absorbed by the organizer or
   shown as a customer-facing surcharge.
