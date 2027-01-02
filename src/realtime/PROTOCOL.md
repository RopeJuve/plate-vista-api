# WebSocket protocol v2.6

Orders change only through this socket. REST reads the current board; it does not create or edit orders. The exceptions (2.8) are all about Pickups ([`docs/payments-contract.md`](../../docs/payments-contract.md)): an online Pickup's guest has no token yet, so its order is placed with the public `POST /r/:slug/pickups` and discarded with `POST /pickups/:pickupToken/cancel`; and a Refund (`POST /sessions/:id/refunds`) takes items off a paid one.

This release is **2.6**. Clients connect with `/ws?v=2`. A missing `v` defaults to `2`. An unknown version is closed with code `4000` and reason `unsupported protocol version`.

## Changelog

### 2.8 (being built, #152)

- A restaurant can switch tables off (#153, see [`docs/payments-contract.md`](../../docs/payments-contract.md) → Restaurant type and switches). `order.create` with a `tableId` then fails with the new error `TABLES_DISABLED` and opens no session.
- A session has a `kind`: `table` or `pickup` ([ADR-0010](../../docs/adr/0010-a-pickup-is-a-session-without-a-table.md)). It is in every `Session`: on the board, on the bill and in `session.opened`. A `pickup` session has no table: its `tableId` and `tableNumber` are `null`, and so is `tableId` on its orders and in its `session.closed`, and `tableNumber` in every event about it. For tables only the new fields change.
- Counter Pickups (#155, see [Pickups](#pickups)). Staff `order.create` takes `pickup` in place of a table. `Order` gains `held`; `Session` gains `pickupNumber` and `guestName`; `sessions` on the board and `session.opened` gain `heldOrder`. New event to the staff room: `pickup.updated`. New error `PICKUP_DISABLED`; `BILL_UNPAID` is now also an ack error. **Do not switch pickup on for a restaurant before its web app understands `kind`.**
- Online Pickups (#157, see [Online Pickups](#online-pickups)). No new message or event: staff first hear of one through `pickup.updated` and `order.created` when it is paid. One that is abandoned (#158) closes without any event.
- An online Pickup's guest follows it live (#159, see [A Pickup's guest](#a-pickups-guest)): a new, read-only kind of guest token. No new event.
- `bill.paymentFailed` and the `refund` of `online_payment.refunded` gain `kind`, `pickupNumber` and `guestName` (#156). A held Pickup can be paid on a card reader: while the reader waits, changing or discarding its order is `BILL_FROZEN`.
- Pausing online Pickups (#160) stops only `POST /r/:slug/pickups`. No message, event or error changes: `order.create`, for a table or a counter Pickup, works while paused.
- Outside Opening Hours a guest's `order.create` and `order.update` fail with the new error `RESTAURANT_CLOSED`. Staff are never refused for it. **Deploy the web app that knows this error first.**
- Refunds of a paid Pickup (#161, see [Pickups](#pickups) and [`docs/payments-contract.md`](../../docs/payments-contract.md) → Refunds). An order's items gain `refundedQuantity`, `Session` gains `refundedCents`. New events: `bill.refunded` (staff room and the session's room) and `refund.updated` (staff room only).
- Refunds of a Pickup paid online or on a card reader (#162): the `refund` of `refund.updated` can be `pending` or `failed`, and gains `pendingReason` and `failure`. No new event.
- A socket ends with the access token it came from, and a staff socket when the account changes (#137, see [Lifetime](#lifetime)). Sockets opened with a ticket now close with `4001` too; before, they had no end. New close code: `1011`. No new message or event.
- After the review of #152: `order.create` with `pickup` can also fail with `PICKUP_UNAVAILABLE` and `BILL_EMPTY`, and `order.update` of a held order with `BILL_EMPTY`; a Refund's `signature` can have `waitsFor`; `recentlyClosed` has up to 50 tables and 50 Pickups. No new message or event.

### 2.7 (being built, #92–#96)

- Card reader payments (see [`docs/payments-contract.md`](../../docs/payments-contract.md) → Card reader payments). Each ticket adds its part here; the release line moves to 2.7 when the last one lands.
- `bill.frozen` gains `kind` (`ONLINE` | `CARD_READER`), `readerName` (`null` for `ONLINE`) and `totalCents`, for online payments too. It is sent when staff start a card reader payment, to the staff room and the session's room.
- `bill.paid` can carry `method: "CARD_READER"`: Stripe's webhook captured the card and recorded the Payment. The bill is never unfrozen in between.
- `GET /sessions/:id/bill` has `freeze` (everyone) and `cardReader`, `cardReaderPayment` (staff only).
- A declined card or a failed reader ends the attempt: `bill.paymentFailed` (staff room only, with `reason` and a staff-readable `message`), then `bill.unfrozen` with `reason: "FAILED"`. `cardReaderPayment` stays on the bill as `FAILED` until a retry or a new start. `POST /sessions/:id/card-reader-payment/retry` freezes the bill again on the same reader.
- `bill.unfrozen` gains `reason`, for online payments too: `CANCELLED` (staff cancelled the card reader payment, the guest went back from Stripe, or an owner/admin unfroze by hand), `EXPIRED` (no card within 3 min, or the Checkout Session expired), `STAFF_PAYMENT` (staff recorded cash or Card Terminal, or closed the table). `FAILED`: a declined card or a failed reader, as above, or a delayed online payment (a bank debit) that Stripe reports failed.

### 2.6

- Call waiter. A guest sends `waiter.call`; staff close it with `waiter.dismiss`. New events to the staff room and the session's room: `waiter.called` and `waiter.dismissed`. Open calls are kept in the socket server's memory only (no database): a socket that connects while one is open receives `waiter.called` for it right after it joins, and a server restart forgets them. Closing the session ends its call.

### 2.5

- Online payments (see [`docs/payments-contract.md`](../../docs/payments-contract.md) → Online payments). New events to the staff room and the session's room: `bill.frozen` and `bill.unfrozen`. New event to the staff room only: `online_payment.refunded`. A session is `paying` while its bill is frozen. `GET /sessions/:id/bill` has `canPayOnline`.

### 2.4

- `GET /api/v1/staff/board`: each entry in `sessions` has `payment`, the same `Payment` as `GET /sessions/:id/bill`, or `null` while unpaid. A board loaded after `bill.paid` or `payment.signed` fired shows the table as paid and the signature's status.

### 2.3

- Paying a bill (see [`docs/payments-contract.md`](../../docs/payments-contract.md)). New events to the staff room and the session's room: `bill.paid` and `payment.signed`. New event to the staff room only: `payment.signFailed`.
- Bill lock: `order.create`, `order.update`, and a ticket cancel on a paid bill fail with the new error `BILL_PAID`.
- Order lines carry `vatRate` (`NORMAL` = 19 %, `REDUCED_1` = 7 %), copied from the category when the order is placed.

### 2.2

- An order has one **ticket** for each station it has items for, and each ticket has its own status. `Order.tickets` is new; `Order.status` is now worked out from the tickets.
- `order.status` and `order.cancel` take an optional `station`. Without it they act on the whole order, so 2.1 clients keep working.
- `order.statusChanged` also carries `tickets`, `totalCents`, and `station` when one ticket was named.
- Staff can cancel one ticket. Its lines stay on the order but come off `totalCents`.
- An order can be edited, and cancelled by a guest, only while every ticket is `pending`.

### 2.1

- Documented `Order`, `Session`, and `GET /staff/board` shapes. Every order payload is produced by `serializeOrder()`.
- Duplicate `clientOrderId` is a successful replay and emits no new event.
- Errors may include `details`. Zod failures use `details.fields`. Rate limits use `RATE_LIMITED`.
- Permission matrix for guest and staff. `rev` on every order and on `order.statusChanged`.
- `session.opened` when the first order opens a session. `session.paid` is reserved and not implemented.
- Staff may create an order with only `tableId`.
- Close codes, 30s heartbeat, short-lived WebSocket tickets, full `menu.updated` items, and documented limits.

### 2.0

- Request ids, acks, and delta events. Tenant rooms. Integer cents.

## Connection

```
GET /ws?v=2&ticket=<ws-jwt>
GET /ws?v=2&token=<jwt>     # deprecated for one release; prefer ticket
```

`POST /api/v1/ws-ticket` (authenticated) returns `{ "ticket": "<jwt>", "expiresIn": 60 }`. The caller must send an employee, owner or customer access token or a guest table token; a ticket is not accepted, there or on any other HTTP route. The ticket is a JWT with `typ: "ws"` and `purpose: "ws"`, the same other claims as the caller, `sourceExp` (when the caller's token expires), and a 60 second expiry. `/ws?ticket=` accepts only tokens whose `purpose` is `"ws"`. A normal API JWT is rejected. A ticket older than 60 seconds is rejected at connect time; once connected, the socket stays open after the ticket expires, until the caller's token does (see [Lifetime](#lifetime)).

`?token=` still accepts an employee or guest API JWT while `ALLOW_LEGACY_WS_TOKEN` is not `false`. With `ALLOW_LEGACY_WS_TOKEN=false` it is closed with `4003`. Do not send long-lived tokens in the URL after clients move to tickets.

The token is an employee JWT, a guest table JWT from `POST /api/v1/auth/table/:qrCode`, or a Pickup guest's JWT from `POST /api/v1/pickups/:pickupToken/guest-token` (2.8). Rooms are taken from that token:

- guest, also a Pickup's: `r:{restaurantId}:session:{sessionId}`
- employee: `r:{restaurantId}:staff`

The server pings every 30 seconds. A socket that misses one pong is terminated on the next sweep and removed from all rooms (about 60 seconds).

A socket with more than 1 MiB of unsent data (`MAX_BUFFERED_BYTES` in `rooms.js`) is terminated when the next event would be sent to it, and removed from all rooms. The client sees an abnormal close (`1006`) and should reconnect with backoff.

### Lifetime

A socket never outlives the access token it was opened with, directly (`?token=`) or through a ticket: 1 hour for staff, 4 hours for a guest, counted from when that token was issued. At that moment the server closes it with `4001`, also when the client is silent. Refreshing the access token does not extend an open socket: get a new ticket with the new token and connect again.

A staff socket also ends when its account changes:

- The employee is deleted: `4003`.
- Their position changes: `4001`. The refreshed token has the new position.

The same is checked when a staff socket connects, so a token from before the change gets the same close code right after the socket opens. If the check itself fails, the code is `1011`.

From the moment the server closes a socket, it gets no more events and its messages are ignored without an ack. After reconnecting, load the board again: events sent meanwhile are not repeated.

## Close codes

| Code | Meaning | Client action |
|---|---|---|
| `4000` | unsupported protocol version | stop; this client is too old or too new |
| `4001` | token expired, or the employee's position changed | refresh token / re-login, then reconnect with a new ticket |
| `4003` | forbidden (bad token, wrong restaurant, employee deleted) | log out |
| `4004` | session closed | guest: show thank-you screen, don't reconnect |
| `4008` | too many violations (3 rate-limit hits) | wait, then reconnect |
| `1001` | server shutting down (SIGTERM) | reconnect with backoff |
| `1008` | too many messages (more than 10 sent before the socket was admitted) | wait for the first ack or reply before sending more, then reconnect |
| `1009` | message larger than 16 KB | shrink the payload and reconnect |
| `1011` | the server could not check the staff account | reconnect with backoff |

Closing a session sends `session.closed`, then closes the guest sockets of that session with `4004`. Staff sockets stay open.

## Objects

Dates are ISO-8601 strings. Money is integer cents. No Mongoose internals (`__v`, populated documents) are included.

### Order

```jsonc
{
  "_id": "string",
  "restaurantId": "string",
  "sessionId": "string",
  "tableId": "string|null",
  "clientOrderId": "string",
  "status": "pending|accepted|preparing|ready|served|cancelled",
  "held": false,
  "rev": 1,
  "tickets": [{
    "station": "kitchen|bar",
    "status": "pending|accepted|preparing|ready|served|cancelled",
    "cancelReason": "string"
  }],
  "items": [{
    "productId": "string",
    "title": "string",
    "unitPriceCents": 450,
    "quantity": 2,
    "lineTotalCents": 900,
    "notes": "string",
    "station": "kitchen|bar",
    "vatRate": "NORMAL|REDUCED_1",
    "refundedQuantity": 0
  }],
  "totalCents": 900,
  "createdAt": "ISO-8601",
  "updatedAt": "ISO-8601"
}
```

`tickets` has one entry for each station the order has items for, kitchen first. A line belongs to the ticket of its `station`. An order of drinks only has one ticket.

`status` is the order as a whole: the slowest ticket that is not cancelled (`bar: served` + `kitchen: preparing` is `preparing`). It is `cancelled` only when every ticket is.

`totalCents` leaves out the lines of a cancelled ticket and refunded items. A fully cancelled order keeps the total of what was cancelled.

`refundedQuantity` (2.8) is how many of the line's `quantity` were refunded; `quantity` and `lineTotalCents` stay as ordered. What a station still has to make is `quantity - refundedQuantity`.

`held` (2.8) is `true` while the order belongs to a Pickup that is not paid. A held order is not a ticket for any station: it appears only as a session's `heldOrder`, on its bill, and in the acks to whoever changes it.

`rev` is an integer that starts at 1 and increments by exactly 1 on every change, in the same write. It is present on every order payload and on `order.statusChanged`. clients must ignore events with rev <= the stored rev.

### Session

```jsonc
{
  "_id": "string",
  "kind": "table|pickup",
  "tableId": "string|null",
  "tableNumber": 1,
  "pickupNumber": 47,
  "guestName": "string|null",
  "refundedCents": 0,
  "status": "open|paying|closed",
  "openedAt": "ISO-8601",
  "closedAt": "ISO-8601|null"
}
```

`kind` (2.8) is `table` for a table's visit; `pickup` has no table, so `tableId` and `tableNumber` are `null`.

`pickupNumber` (2.8) is a Pickup's number, `null` until it is paid and always `null` for a table. `guestName` (2.8) is the name a Pickup is for, `null` when none was given. `refundedCents` (2.8) is what was given back of a Pickup's payment, 0 when nothing was.

### GET /api/v1/staff/board

Staff snapshot of open sessions and their non-cancelled orders. Order objects are byte-identical to ack and event orders.

```jsonc
{
  "sessions": [/* Session + "joinCode": "K7QM" + "payment": {/* Payment */} | null + "heldOrder": {/* Order */} | null */],
  "recentlyClosed": [/* Session + "totalCents": 1800 — closed in the last 12 hours, newest first, at most 50 tables and 50 Pickups */],
  "orders": [/* Order — open sessions only, never a held one */],
  "tables": [{
    "_id": "string",
    "tableNumber": 1,
    "capacity": 4,
    "status": "vacant|occupied|reserved",
    "qrCode": "string"
  }]
}
```

`payment` (2.4) on an open session is `null` until its bill is paid, then the same `Payment` as `GET /sessions/:id/bill`, including `signature.status` (`PENDING` until the TSE signs it, then `SIGNED`). Use it to show a table as paid when the board loads; `bill.paid` and `payment.signed` keep it current afterwards. `recentlyClosed` has no `payment`.

`heldOrder` (2.8) is the order of a counter Pickup waiting for its payment, and `null` once it is paid and for every table. An online Pickup is not on the board at all until it is paid. `joinCode` is `null` for a Pickup. A discarded Pickup is not in `recentlyClosed`.

### GET /api/v1/sessions/:id/bill

Staff can read any session of their restaurant. A guest can read only the session in their table token. Works for open and closed sessions. Cancelled orders are excluded.

```jsonc
{ "sessionId": "string", "session": {/* Session */}, "orders": [/* Order */], "totalCents": 1800, "payment": {/* Payment */}, "refunds": [/* Refund */], "canPayOnline": false }
```

`payment` (2.3) is `null` until the bill is paid. `canPayOnline` (2.5) says whether the guest may pay online now. `refunds` (2.8) are the bill's Refunds, oldest first; a guest sees them without the reason. After a refund `totalCents` is what is left, and `payment.amountCents` is still what was paid. The `Payment` and `Refund` shapes are in [`docs/payments-contract.md`](../../docs/payments-contract.md).

An order that races a session close is rejected with `SESSION_CLOSED`; it never lands in a closed session.

### GET /api/v1/sessions/:id/receipt-token

Polled by the guest's app after paying, until the payment exists; then open the receipt with `GET /api/v1/receipts/:receiptToken`. Same access as the bill (a guest only their own session, also after it is closed). Rate limited to 60 requests a minute per IP.

```jsonc
200 { "receiptToken": "string" }   // the bill has a Payment (any method)
202 { "status": "PAYING" }         // the session is paying: online payment in progress
404                                // no payment and not paying
```

## Client → server

```json
{ "type": "order.create", "requestId": "uuid", "payload": { "clientOrderId": "uuid", "items": [{ "productId": "...", "quantity": 2, "notes": "" }], "tableId": "...", "sessionId": "..." } }
{ "type": "order.update", "requestId": "uuid", "payload": { "orderId": "...", "items": [{ "productId": "...", "quantity": 1 }] } }
{ "type": "order.status", "requestId": "uuid", "payload": { "orderId": "...", "status": "accepted", "station": "bar" } }
{ "type": "order.cancel", "requestId": "uuid", "payload": { "orderId": "...", "reason": "guest left", "station": "kitchen" } }
```

```json
{ "type": "order.create", "requestId": "uuid", "payload": { "clientOrderId": "uuid", "items": [], "pickup": { "guestName": "Ada" } } }
{ "type": "order.update", "requestId": "uuid", "payload": { "orderId": "...", "items": [], "pickup": { "guestName": "Ada" } } }
```

`pickup` (2.8) makes the order a Pickup; see [Pickups](#pickups).

`station` is optional on both:

- `order.status` with a `station` moves that ticket. Without one it moves the ticket (or tickets) holding the order back, the ones at the order's own `status`; when all tickets are level that is every ticket.
- `order.cancel` with a `station` cancels that ticket. Without one it cancels every ticket that is not already cancelled, and fails with `INVALID_TRANSITION` if any of them is past `accepted`.
- A `station` the order has no ticket for is `NOT_FOUND`.

```json
{ "type": "waiter.call", "requestId": "uuid", "payload": {} }
{ "type": "waiter.dismiss", "requestId": "uuid", "payload": { "sessionId": "..." } }
```

`waiter.call` (2.6, guest only) asks for a waiter at the guest's own table. It works while the bill is frozen. While that table's call is open, calling again acks with the open call and sends no event. Ack: `{ "call": { "sessionId", "tableId", "tableNumber", "calledAt" } }`.

`waiter.dismiss` (2.6, staff only) closes the call of a session of their restaurant. Closing a call that is not open acks `ok: true` and sends nothing. Ack: `{ "sessionId": "..." }`.

### Permissions

| Message | Guest | Staff |
|---|---|---|
| `order.create` | own session only | yes (needs `tableId`, `sessionId` or `pickup`) |
| `order.update` | own session, every ticket `pending` | every ticket `pending` |
| `order.status` | `FORBIDDEN` | yes, any ticket |
| `order.cancel` | own session, whole order, no ticket started | a ticket that is `pending` / `accepted` |
| `waiter.call` | own session | `FORBIDDEN` |
| `waiter.dismiss` | `FORBIDDEN` | yes |

A Pickup's guest (2.8) sends nothing: every message is `FORBIDDEN`.

A guest `order.cancel` with a `station` is `FORBIDDEN`. Staff of any position may move or cancel any ticket; the bar and kitchen screens decide what is shown, not what is allowed.

A guest is bound to the session in their token. `tableId` or `sessionId` in a guest payload is ignored. A guest acting on another session's order receives `NOT_FOUND`. Any table number in a payload is ignored for routing.

Staff `order.create` with only `tableId` joins that table's open session. If the table is vacant, the server opens a session (same unique-index protection as a guest's first order). The first order that opens a session emits `session.opened` to the staff room, then `order.created`.

Resending `order.create` with a `clientOrderId` that already exists in this restaurant returns `ok: true` with the existing order and emits no new event.

### Pickups

A Pickup (2.8) is a session without a table and with exactly one order, paid before the kitchen and bar see it.

1. **Enter.** Staff of any position send `order.create` with `pickup: {}` or `pickup: { "guestName": "Ada" }` (at most 60 characters; blank means none), and no `tableId` or `sessionId`. It opens the session and saves the order as **held**. The ack has the order with `held: true` and its `sessionId`. Staff screens get `session.opened` with `heldOrder`; there is no `order.created`. A guest sending `pickup` is `FORBIDDEN`. With pickup switched off it is `PICKUP_DISABLED`; while the server cannot take Pickups at all it is `PICKUP_UNAVAILABLE`. An order that costs nothing is `BILL_EMPTY`: nobody could pay it, so it would never reach the kitchen. Resending the same `clientOrderId` returns the same order.
2. **Change.** Until it is paid, any staff member can send `order.update`, also with `pickup: { "guestName" }` to change the name (left out: the name stays; blank: removed). Staff screens get `pickup.updated`, not `order.updated`. An edit that leaves nothing to pay for is `BILL_EMPTY`; the order stays as it was. `pickup` on any other order is `VALIDATION`.
3. **Discard.** Until it is paid, any staff member can send `order.cancel` without a `station`; no reason is needed. The session closes: staff screens get `session.closed` only. A `station` is `BILL_UNPAID`, and so is every `order.status` on a held order except `cancelled`, which discards it.
4. **Pay.** Any payment of the bill, also one captured on a card reader, **releases** the order, once. While a card reader waits for the card, steps 2 and 3 are `BILL_FROZEN`; if it is declined, cancelled or expires, the order is still held. After the commit, in this order: `pickup.updated` with the `pickupNumber` and `heldOrder: null` (staff room), `order.created` with the order, now `held: false` and with its `rev` one higher, and `bill.paid`. From here the bill is paid: no edits, no cancels.
5. **Work and hand over.** Tickets move with `order.status` as at a table, also when pickup has been switched off meanwhile. When the last ticket that is not cancelled becomes `served`, `order.statusChanged` is followed by `session.closed`.
6. **Refund.** An owner or admin refunds a paid Pickup over REST (`POST /sessions/:id/refunds`), also a closed one, in full or some items and quantities of it (#163), as often as something is left. The items' `refundedQuantity` goes up. Every ticket with nothing left on it that is not `served` is cancelled, whatever its status, with the `cancelReason` "Refunded"; the others keep their status and can be handed over, which closes the Pickup as in step 5. After the commit, in this order: `order.updated` with the whole order (only while the Pickup was open), `bill.refunded`, `refund.updated`, and `session.closed` when that left nothing to hand over. When Stripe has to send the money back (#162), all of this happens only once Stripe accepted it, which can be later and without a request; before that staff get `refund.updated` alone, with `status` `pending` or `failed`, and the tickets go on.

`pickup.updated` carries the whole session as the board shows it. Clients replace the session they have, or add it when they don't have it.

Another `order.create` with a Pickup's `sessionId` is `VALIDATION` (`BILL_PAID` once it is paid): more food is a new Pickup.

#### Online Pickups

A guest places an online Pickup (#157) over HTTP and pays it on Stripe; see [`docs/payments-contract.md`](../../docs/payments-contract.md) → Online Pickups. Its bill is frozen from the start, and there is nothing for staff to do before it is paid, so until then staff cannot see it at all:

- No event is sent about it: no `session.opened`, `bill.frozen` or `bill.unfrozen`, and no `session.closed` or `order.statusChanged` when it is abandoned (cancelled by the guest, expired, or its payment failed, #158). Only a Late Payment for one is announced, with `online_payment.refunded`.
- It is not on the board, and every `/sessions/:id/…` route answers staff `404` for it.
- `order.create` with its `sessionId`, and `order.update`, `order.status` and `order.cancel` with its `orderId`, are `NOT_FOUND`. `order.create` with a `clientOrderId` it already uses is `VALIDATION`.

Paying releases it exactly as in step 4 above: `pickup.updated` (which adds the session to staff screens), `order.created`, then `bill.paid` with `method: "ONLINE"`. From there it is worked like a counter Pickup.

#### A Pickup's guest

The guest of an online Pickup (#159) exchanges the pickup token for a guest token bound to its session and connects with it, before or after paying; see [`docs/payments-contract.md`](../../docs/payments-contract.md) → Following a Pickup. This guest only listens:

- Every message is answered with a `FORBIDDEN` ack, whatever its type, and the rate limit still counts it.
- The socket is in the Pickup's own session room, so it gets the events of that Pickup and `menu.updated`, and none of any other session.
- Paid: `order.created`, then `bill.paid`. Neither has the Pickup Number: read `GET /pickups/:pickupToken` again on them.
- Abandoned instead (#158): no event, and the socket stays connected. While it is `awaiting_payment`, read the status from time to time, and disconnect once it is `abandoned`.
- Then `order.statusChanged` for every ticket moved, whose `status`, `tickets` and `rev` are those of `PickupStatus`. The last one, `served`, is followed by `session.closed` and close code `4004`, always in this order.
- Refunded (#162): `order.updated`, `bill.refunded`, and `session.closed` with close code `4004` when that closed the Pickup. A refund is made over HTTP, so here the close can overtake the other two: read the status again after `bill.refunded` and once after `4004`, which has it all.
- After connecting or reconnecting, read the status again: events sent meanwhile are not repeated. After `4004` don't reconnect; the status stays readable.

## Server → requester

Exactly one ack per message, carrying the same `requestId`:

```json
{ "type": "ack", "requestId": "uuid", "ok": true, "data": { "order": {} } }
{ "type": "ack", "requestId": "uuid", "ok": false, "error": { "code": "OUT_OF_STOCK", "message": "..." } }
```

Error codes: `VALIDATION`, `NOT_FOUND`, `OUT_OF_STOCK`, `FORBIDDEN`, `INVALID_TRANSITION`, `SESSION_CLOSED`, `BILL_PAID`, `BILL_FROZEN`, `BILL_UNPAID`, `BILL_EMPTY`, `TABLES_DISABLED`, `PICKUP_DISABLED`, `PICKUP_UNAVAILABLE`, `RESTAURANT_CLOSED`, `RATE_LIMITED`, `INTERNAL`.

`BILL_PAID` (2.3): the session's bill is paid, so it takes no more orders or cancellations. `order.create`, `order.update`, and `order.cancel` of a ticket on that bill fail with it.

`BILL_FROZEN` (2.5): a guest is paying the bill online, so it takes no orders or cancellations until the payment completes or is abandoned. `order.create`, `order.update`, and `order.cancel` fail with it; `order.status` moving a ticket forward still works. A guest's socket stays connected while the bill is frozen.

`TABLES_DISABLED` (2.8): the restaurant has switched tables off, so a staff `order.create` with a `tableId` opens no session.

`RESTAURANT_CLOSED` (2.8): it is outside the restaurant's Opening Hours, so a guest's `order.create` and `order.update` fail with it; `details.nextOpensAt` is when it next opens (an ISO instant, or `null`). Everything else works: a guest's `order.cancel` and `waiter.call`, resending an `order.create` that was accepted before, and every message of staff. A session that is closed, paid or frozen is refused with its own code first.

`PICKUP_DISABLED` (2.8): the restaurant does not have pickup switched on, so `order.create` with `pickup` opens no session.

`BILL_EMPTY` (2.8): a counter Pickup costs 0 cents, on `order.create` with `pickup` or `order.update` of a held order. A table's order may cost nothing.

`PICKUP_UNAVAILABLE` (2.8): this server cannot take Pickups yet (its database is missing a migration), so `order.create` with `pickup` opens no session. Tables, and Pickups entered before, carry on. Show the message; trying again helps only once the server is set up.

`BILL_UNPAID` (2.8 on this socket): the order is held until its Pickup is paid, so none of its tickets can be moved or cancelled on its own.

`details` is optional:

```jsonc
{ "code": "OUT_OF_STOCK", "message": "Out of stock", "details": { "productIds": ["..."] } }
{ "code": "VALIDATION", "message": "...", "details": { "fields": { "items.0.quantity": "must be >= 1" } } }
{ "code": "INVALID_TRANSITION", "message": "...", "details": { "from": "ready", "to": "pending" } }
{ "code": "RATE_LIMITED", "message": "Too many messages", "details": { "retryAfterMs": 1000 } }
```

An unknown `type` is `VALIDATION`. The 11th message within 10 seconds is `RATE_LIMITED`, not `VALIDATION`. A third rate-limit violation closes the socket with `4008`. An expired token is closed with code `4001`.

## Server → room

```json
{ "type": "event", "event": "session.opened", "data": { "session": { "joinCode": "K7QM" } } }
{ "type": "event", "event": "pickup.updated", "data": { "session": { "kind": "pickup", "pickupNumber": 47, "guestName": "Ada", "joinCode": null, "payment": {}, "heldOrder": null } } }
{ "type": "event", "event": "order.created", "data": { "order": {} } }
{ "type": "event", "event": "order.updated", "data": { "order": {} } }
{ "type": "event", "event": "order.statusChanged", "data": { "orderId": "...", "status": "pending", "rev": 2, "tickets": [], "totalCents": 1800, "station": "bar" } }
{ "type": "event", "event": "session.closed", "data": { "sessionId": "...", "tableId": "..." } }
{ "type": "event", "event": "menu.updated", "data": { "_id": "...", "title": "...", "priceCents": 450, "inStock": true, "category": "food", "archived": false } }
{ "type": "event", "event": "bill.paid", "data": { "sessionId": "...", "paymentId": "...", "receiptToken": "...", "method": "CASH|CARD_TERMINAL|ONLINE|CARD_READER", "totalCents": 1800 } }
{ "type": "event", "event": "bill.refunded", "data": { "sessionId": "...", "refundId": "...", "amountCents": 1800, "refundedCents": 1800, "receiptToken": "..." } }
{ "type": "event", "event": "refund.updated", "data": { "refund": { "id": "...", "status": "pending|done|failed", "pendingReason": "PROCESSING|INSUFFICIENT_BALANCE|UNCONFIRMED|null", "failure": { "reason": "DECLINED", "message": "...", "failedAt": "ISO-8601" }, "signature": { "status": "PENDING|SIGNED|FAILED", "waitsFor": "PAYMENT" } } } }
{ "type": "event", "event": "payment.signed", "data": { "paymentId": "...", "receiptToken": "..." } }
{ "type": "event", "event": "payment.signFailed", "data": { "paymentId": "..." } }
{ "type": "event", "event": "bill.frozen", "data": { "sessionId": "...", "expiresAt": "ISO-8601", "kind": "ONLINE|CARD_READER", "readerName": "Bar|null", "totalCents": 1800 } }
{ "type": "event", "event": "bill.unfrozen", "data": { "sessionId": "...", "reason": "CANCELLED|EXPIRED|STAFF_PAYMENT|FAILED" } }
{ "type": "event", "event": "bill.paymentFailed", "data": { "sessionId": "...", "tableNumber": 4, "kind": "table|pickup", "pickupNumber": null, "guestName": "string|null", "readerName": "Bar", "amountCents": 1800, "reason": "DECLINED|INSUFFICIENT_FUNDS|LOST_OR_STOLEN_CARD|EXPIRED_CARD|PROCESSING_ERROR|CANCELLED_ON_READER|READER_OFFLINE|OTHER", "message": "The card was declined.", "failedAt": "ISO-8601" } }
{ "type": "event", "event": "waiter.called", "data": { "sessionId": "...", "tableId": "...", "tableNumber": 7, "calledAt": "ISO-8601" } }
{ "type": "event", "event": "waiter.dismissed", "data": { "sessionId": "..." } }
{ "type": "event", "event": "online_payment.refunded", "data": { "refund": { "id": "...", "sessionId": "...", "tableNumber": 1, "kind": "table|pickup", "pickupNumber": null, "guestName": "string|null", "amountCents": 1800, "reason": "BILL_ALREADY_PAID|BILL_NOT_FROZEN|SESSION_CLOSED", "refundedAt": "ISO-8601" } } }
```

`bill.frozen` (2.5) is sent when a guest starts paying online: the session is `paying`, and orders and cancels fail with `BILL_FROZEN` until `bill.unfrozen` (2.5: the guest went back, the payment expired, or staff unfroze it) or `bill.paid` with `method: "ONLINE"`. After `bill.paid` the session is `open` again and the bill is paid. Both go to the staff room and the session's room. `online_payment.refunded` (2.5) goes to the staff room only, when a Late Payment was refunded.

From 2.7 staff also freeze the bill for a card reader payment: `bill.frozen` has `kind: "CARD_READER"` and the reader's `readerName`, and it ends with `bill.paid` (`method: "CARD_READER"`) or `bill.unfrozen`. `bill.unfrozen` carries `reason` for both kinds: `CANCELLED`, `EXPIRED`, `STAFF_PAYMENT`, or `FAILED` (a card reader failed, or a delayed online payment failed). `bill.paymentFailed` (2.7) goes to the staff room only, when the card was declined or the reader failed; `bill.unfrozen` with reason `FAILED` always follows it. A Pickup whose payment failed is not paid, so its `pickupNumber` there is `null` (2.8); `guestName` and `sessionId` say which it is.

`bill.paid` (2.3) is sent when staff record a payment; the bill takes no more orders or cancellations after it. `payment.signed` (2.3) is sent when the TSE has signed that payment, so the receipt at `GET /api/v1/receipts/:receiptToken` now shows the signature. Both go to the staff room and the session's room. `payment.signFailed` (2.3) goes to the staff room only, when signing the payment failed; owners and admins can retry it through `/api/v1/tse/failed`. Payloads and the REST side are in [`docs/payments-contract.md`](../../docs/payments-contract.md).

`bill.refunded` (2.8) is sent once, when a Refund takes effect; `refundedCents` is the Session's new value and `receiptToken` opens `GET /api/v1/refund-receipts/:receiptToken`. It never says why. `refund.updated` (2.8, staff room only) carries the whole `Refund` each time it changes: pending at Stripe, done, failed (also after it was done), signed, or signing it failed. `signature.waitsFor: "PAYMENT"` is there while its signature waits for the one of its Payment; nobody has to do anything for the Refund then. A `failed` one with a `refundedAt` stays in effect: change nothing on the order.

`order.statusChanged` carries the order's `status`, all its `tickets`, and its `totalCents` after the change; `station` is present when the message named one. Cancel emits it too, with `reason`; `status` is `"cancelled"` only when that was the order's last ticket. `session.opened` goes to the staff room only, when a session opens: the first guest's scan (`POST /auth/table/:qrCode` answering `opened: true`), or a staff order on a vacant table. A guest's first order joins the session their scan opened, so it sends none. `session.opened` and `pickup.updated` (2.8, staff room only) carry `heldOrder` for a Pickup. Other order events go to that session's room and the staff room.

`menu.updated` is sent on any menu change (create, price, name, stock, archive) and carries the full item. Clients should replace the item in their menu cache.

Menu updates go to every room for the restaurant.

Each ticket moves `pending → accepted → preparing → ready → served` on its own, so the bar can serve the drinks while the kitchen is still cooking. Staff can cancel a ticket that is `pending` or `accepted`; the guest who owns the session can cancel the order while no ticket has started. Adding food during a meal creates a new order in the same session. An order can be edited while every ticket is `pending`; the edit rebuilds the tickets from the new items.

Money on an order is integer cents (`unitPriceCents`, `lineTotalCents`, `totalCents`), copied from the menu at creation.

## Limits

| Limit | Value | Error |
|---|---|---|
| Message size | 16 KB | socket closed with `1009` |
| Rate limit | 10 messages / 10 seconds per socket | ack `RATE_LIMITED` with `details.retryAfterMs` |
| Messages held before admission | 10 per socket (sent while a guest's session is still being checked; handled after admission under the rate limit) | socket closed with `1008` |
| Items per order | 50 | ack `VALIDATION`, `details.fields.items` |
| Quantity per item | 99 | ack `VALIDATION`, `details.fields["items.0.quantity"]` |
| Notes length | 200 characters | ack `VALIDATION`, `details.fields["items.0.notes"]` |

## Deployment

Vercel serves this Express app and does not own sockets. Render runs `src/server.js`, which listens and attaches `/ws`. A Vercel-side change that must be live calls `POST {RENDER_INTERNAL_URL}/internal/emit` with header `x-internal-secret`; deleting an employee or changing their position calls `/internal/close-employee-sockets` the same way. Requests without that secret get `401`.
