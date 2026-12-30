# A Pickup is a session without a table

A Pickup is an order collected at the counter, with no table. We store it as the same session that already stands for a table's Bill: the session has a `kind`, `table` or `pickup`, and only a `table` session has a table. Orders, Payments and refunded Late Payments keep a reference to the table only when there is one. Freezing the Bill, payments, Receipts, tickets (ADR-0002) and TSE signing (ADR-0003, ADR-0005) already work from the session, so Pickups use the same code as tables instead of a second copy of it.

## Considered Options

- **A parallel model for Pickups.** Leaves table sessions alone, but every rule about a Bill (one Payment, frozen while paying, signed, Late Payments refunded) would have to be written and kept in step twice.
- **A hidden fake table per restaurant or per Pickup.** Needs no change to the records, but a table can have only one open session, so it takes a fake table for every Pickup, and each one has to be filtered out of the floor plan, QR codes, table numbers and statistics. One forgotten filter shows staff a table that isn't there.

## Consequences

- The rule of one open session per table covers only sessions that have a table; otherwise a restaurant's second open Pickup would collide with its first. The old index counts every session without a table as the same table, so `npm run migrate:session-table-index` must have replaced it before pickup is switched on for any restaurant. While the old index exists no Pickup can be started (`PICKUP_UNAVAILABLE`). The servers only look for it and never drop it: an older version may still run and rely on it.
- Code that needs a table must cope with there being none: `tableId` and `tableNumber` are `null`, and a Receipt has no `tableNumber`.
- Sessions saved before `kind` existed read as `table`; nothing is backfilled.
- Clients tell the two apart by `kind`, not by a missing table.
