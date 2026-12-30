# Plate Vista API

VAT rates per category (bar 19 % `NORMAL`, kitchen 7 % `REDUCED_1`; see `docs/adr/0004-vat-rate-belongs-to-category.md`) must be confirmed by a Steuerberater before going live.

## Migrations

Each migration is a script in `package.json` (`npm run migrate:…`) that is safe to run again. It uses `MONGO_DB_URL`.

**Before pickup is switched on for any restaurant**, run this once per database, after the version that contains it is deployed everywhere (Vercel and Render). An older version that starts afterwards creates the old index again; then run it again.

```
npm run migrate:session-table-index
```

It replaces the index that allows one open session per table with one that covers only sessions with a table. The old index allows only one open Pickup in the whole database (see `docs/adr/0010-a-pickup-is-a-session-without-a-table.md`). So while it exists, no Pickup can be started: staff and guests get `PICKUP_UNAVAILABLE`, and the log says which script to run. Tables are not affected. The servers look for the index themselves, so Pickups work right after the migration, without a restart; when the index comes back they notice within a minute. An online Pickup that was paid in that minute is not refunded: Stripe repeats the event, for up to about three days, until the order can be placed.

It changes no sessions, and tables stay protected while it runs.
