# Plate Vista API

VAT rates per category (bar 19 % `NORMAL`, kitchen 7 % `REDUCED_1`; see `docs/adr/0004-vat-rate-belongs-to-category.md`) must be confirmed by a Steuerberater before going live.

## Migrations

Each migration is a script in `package.json` (`npm run migrate:…`) that is safe to run again. It uses `MONGO_DB_URL`.

**Before pickup is switched on for any restaurant**, run this once per database, after the version that contains it is deployed everywhere (Vercel and Render). An older version that starts afterwards creates the old index again; then run it again.

```
npm run migrate:session-table-index
```

It replaces the index that allows one open session per table with one that covers only sessions with a table. Without it, a second open Pickup fails (see `docs/adr/0010-a-pickup-is-a-session-without-a-table.md`). It changes no sessions, and tables stay protected while it runs.
