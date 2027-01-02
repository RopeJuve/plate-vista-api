# Plate Vista API

VAT rates per category (bar 19 % `NORMAL`, kitchen 7 % `REDUCED_1`; see `docs/adr/0004-vat-rate-belongs-to-category.md`) must be confirmed by a Steuerberater before going live.

## Register the Checkout's domain

Apple Pay on our own Checkout needs the guest app's domain on every restaurant's Payout Account (`docs/adr/0013-guests-pay-on-our-own-checkout-with-stripes-fields.md`). New ones get it by themselves, and the server with `ENABLE_JOBS=true` retries any that are missing. Run this once per Stripe mode to do the existing ones at once and see the result:

```
npm run register:checkout-domain
```

It uses `MONGO_DB_URL`, `STRIPE_SECRET_KEY` and `GUEST_APP_URL`, which must be the guest app's live https address. It logs how many accounts were registered, had it already or failed (with the reason), goes on after a failure, and ends with exit code 1 if any failed. It is safe to run again.

## Migrations

Each migration is a script in `package.json` (`npm run migrate:…`) that is safe to run again. It uses `MONGO_DB_URL`.

**Before pickup is switched on for any restaurant**, run this once per database, after the version that contains it is deployed everywhere (Vercel and Render). An older version that starts afterwards creates the old index again; then run it again.

```
npm run migrate:session-table-index
```

It replaces the index that allows one open session per table with one that covers only sessions with a table. The old index allows only one open Pickup in the whole database (see `docs/adr/0010-a-pickup-is-a-session-without-a-table.md`). So while it exists, no Pickup can be started: staff and guests get `PICKUP_UNAVAILABLE`, and the log says which script to run. Tables are not affected. The servers look for the index themselves, so Pickups work right after the migration, without a restart; when the index comes back they notice within a minute. An online Pickup that was paid in that minute is not refunded: Stripe repeats the event, for up to about three days, until the order can be placed.

It changes no sessions, and tables stay protected while it runs.
