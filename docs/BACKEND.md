# Supabase-only backend topology

Production uses one backend platform: Supabase.

```text
React browser
  -> Supabase Edge Functions (public/staff API and authorization boundary)
    -> Supabase-managed PostgreSQL (inventory and transactional state)
    -> Supabase Auth (staff identities)
    -> Supabase Realtime Broadcast (sanitized seat deltas)
```

No independently hosted PostgreSQL server, application server, or direct browser database connection is part of the deployment. `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are the only Supabase browser settings. The service-role key exists only in the Edge Function environment.

The repository's `postgres` development package is a database test driver. It connects to the PostgreSQL instance inside `supabase start` so the test suite can create 20 genuinely concurrent transactions and verify row locking. It is not imported anywhere under `src/`, not included in the browser bundle, and does not represent another production service.

Test/demo mode is separate: it dynamically loads the local JSON-backed repository and does not initialize the Supabase client or make network requests.

## Relationship to the client's main system

The client has a main database, and the two services may need to exchange data
later. Its database, access model, and backup setup have not been inspected.
The deployment choice below is a recommendation, not an approved decision.

Prefer dedicated Supabase projects for ticketing staging and production, separate
from the client's main project. They can belong to the same Supabase organization
if ownership and access allow it. Each ticketing project uses its own
Supabase-managed database, Auth, credentials, migrations, and backup/recovery
settings. This does not require provisioning a standalone PostgreSQL service.

Ticketing handles customer details, orders, payments, and QR bearer tokens.
Separate projects reduce the impact of a credential leak, incorrect migration,
or incident on the client's main system, and allow each service to manage
access, releases, and recovery independently. This isolation has operational
and potentially financial costs: review project pricing, maintenance, access,
backups, and any cross-project integration requirements before deciding.

A separate PostgreSQL schema inside the existing Supabase project provides
organization, not the same isolation. Project-level privileged credentials
and privileged functions can bypass row-level security (RLS) and may access
both systems' data; one database incident or incorrectly scoped migration can
affect both. Keeping staging and production separate remains necessary either
way.

If a shared project is chosen, first confirm that the services have the same
owner/operator, security and retention requirements, release and on-call
arrangements, and that the client accepts the wider impact of incidents. Use a
dedicated ticketing schema, least-privilege roles, and ticketing-owned migrations
and APIs. Review existing `public` schema migrations and privileged functions
before deployment: they are written for this project's database and are not
ready to be applied blindly to a shared client database.

## Possible future integration

Separate databases do not prevent integration. Keep ticketing as the source of
truth for its orders and tickets, use stable identifiers, and define an explicit
contract before sharing data or linking customer identities. Share only the
fields the receiving system needs, through an authenticated API or events such
as `ticket.paid` and `ticket.refunded`. Avoid cross-service database joins and
direct writes to the other service's tables.

For event delivery, use a durable transactional outbox or equivalent, retries,
and idempotent handling so a temporary failure or duplicate delivery does not
lose or repeat a business action. These integration events and their receiver
are proposals, not implemented features. The existing email outbox described
in the architecture is for email delivery and is not a client-system integration.

Creating hosted staging and production projects requires organization access
and cannot be encoded as a repository-side action. Once projects exist, link
and deploy this repository with the Supabase CLI.
