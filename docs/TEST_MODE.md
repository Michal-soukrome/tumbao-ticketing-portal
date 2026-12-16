# Local test/demo mode

`VITE_TEST_MODE=true` selects `src/test-mode/mock-ticketing-service.ts` through the repository factory. Route components depend only on `TicketingService`; they never import mock code.

Safety boundaries:

- test mode is accepted only when Vite reports `DEV` and the non-production build constant permits it;
- Vite refuses to create a production build if the flag is true, and runtime initialization has a second development-only guard;
- the Supabase module is dynamically imported only in production mode, so creating test mode does not instantiate a client;
- the mock module contains no network calls and persists only under the namespaced `tumbao:test-data:v6` local-storage key;
- demo admin access and instant payment exist only inside the mock implementation.

The demo event and fixtures are in `src/test-mode/seed.json`; the seat layout and prices come from `data/seats_from_xlsx.json`. Mock transitions intentionally mirror production concepts: one allocation per seat, all-or-nothing reservation, server-style expiry sweeps, paid orders converting HELD to SOLD, ticket creation after payment, and atomic single-use check-in.

Reset from the yellow test-mode banner or clear the `tumbao:test-data:v6` local-storage key. Resetting never touches Supabase. Older v5 demo data remains in browser storage but is not loaded by the new layout.

The admin order list shows each ticket's manual code, seat, and check-in status
in test mode. This is a snapshot of the current browser's data, not a shared or
offline gate list. Reload it to refresh statuses. Production requires the
staff-authorized `list-orders` API to supply the same ticket details; until
then, the list displays them as unavailable.

New demo purchases receive random manual ticket codes generated with Web
Crypto. Previously issued demo tickets keep their original codes; resetting
demo data removes purchases and restores the fixed, predictable seed tickets.
Demo data is not suitable for real admission. Production ticket issuance and
check-in must independently generate and protect unguessable codes.

The seat map refreshes availability every five seconds while the page is
visible. Demo state remains local to the same browser origin; it cannot
demonstrate sharing between separate devices.
