# Payments contract

The API contract for paying a **Bill**, signing with the **TSE**, and the guest's **Receipt** (#19, #20). Later API tickets implement it, and the frontend (`RopeJuve/plate-vista-react`) builds its mocks from it.

Background:

- [ADR-0003: The TSE signs each order and each payment](adr/0003-tse-signs-each-order-and-each-payment.md)
- [ADR-0004: The VAT rate belongs to the category](adr/0004-vat-rate-belongs-to-category.md)
- [ADR-0005: TSE signing runs on the Render server](adr/0005-tse-signing-runs-on-render.md)
- [ADR-0008: Card readers are server-driven Stripe smart readers; no Tap to Pay](adr/0008-card-readers-are-server-driven-smart-readers-no-tap-to-pay.md)
- [ADR-0010: A Pickup is a session without a table](adr/0010-a-pickup-is-a-session-without-a-table.md)
- [ADR-0012: A Refund is its own signed record](adr/0012-a-refund-is-its-own-signed-record.md)
- [ADR-0013: Guests pay on our own Checkout, with Stripe's fields in it](adr/0013-guests-pay-on-our-own-checkout-with-stripes-fields.md)
- [`GLOSSARY.md` → Paying](../GLOSSARY.md#paying): Bill, Payment, Refund, Receipt, TSE, VAT Rate

The realtime part is in [`src/realtime/PROTOCOL.md`](../src/realtime/PROTOCOL.md) as v2.3, v2.5 for online payments, v2.7 for card reader payments, and v2.8 for Pickups and Refunds.

**Change rule:** this document is the contract between the API and `RopeJuve/plate-vista-react`. Any change to it (a path, a field, an error code, an event) is made here first, in its own commit, before the code that implements it, and the change is announced with a comment on every affected React issue.

## Conventions

All paths are under `/api/v1`. The tenant comes from the auth token, like existing routes. Errors use the existing `AppError` shape. Money is integer cents; dates are ISO-8601 strings.

A bill can have no table (ADR-0010; the session's `kind` is `pickup`, see [`PROTOCOL.md` → Session](../src/realtime/PROTOCOL.md#session)). Every `tableNumber` below is then `null`, and a Receipt leaves it out.

**Which bill it is (#156).** Every shape below with a `tableNumber` also says what the bill is for, so a screen can show "Table 4" or "Pickup 47":

```ts
kind: 'table' | 'pickup',
pickupNumber: number | null,   // null for a table, and for a Pickup that was never paid
```

A Pickup gets its number with its Payment, so one that is still being paid, or was abandoned, has none. The staff shapes that can show such a Pickup (a Card Reader's `busyWith`, `CARD_READER_BUSY`, `bill.paymentFailed`, `OnlinePaymentRefund`) therefore also have `guestName: string | null`, the name the Pickup is for; `null` for a table or when none was given. `sessionId` always identifies it. `FailedSignature` already has a `kind` of its own, so there it is `billKind`. For tables only these fields are new.

## Enums

```ts
VatRate         = 'NORMAL' | 'REDUCED_1'                   // 19 % | 7 %
PaymentMethod   = 'CASH' | 'CARD_TERMINAL' | 'CARD_READER' | 'ONLINE'
                  // ONLINE only from Stripe: its webhook, or Stripe read back while the bill is frozen
                  // CARD_READER only from Stripe: the webhook that captures the card reader payment
SignatureStatus = 'PENDING' | 'SIGNED' | 'FAILED'
RefundStatus    = 'pending' | 'done' | 'failed'             // (#161) see Refunds
```

## Changes to existing shapes

```ts
Category (existing)    + vatRate: VatRate
Order line (existing)  + vatRate: VatRate   // copied when the order is placed
```

## Restaurant legal details (owner, admin)

```
GET /restaurant/legal  -> 200 LegalDetails (fields null until filled in)
PUT /restaurant/legal  LegalDetails -> 200 LegalDetails | 400 VALIDATION
```

```ts
LegalDetails = {
  legalName,
  address: { street, zip, city, country: 'DE' },
  taxNumber?,
  vatId?,
}
// taxNumber or vatId is required
```

## Restaurant type and switches (#153)

```
GET   /restaurant/settings  -> 200 RestaurantSettings            // owner, admin, bar, kitchen; guest → 403
PATCH /restaurant/settings  Partial<RestaurantSettings>          // owner, admin; bar, kitchen, guest → 403
                            -> 200 RestaurantSettings
                            -> 400 VALIDATION
                            -> 409 TABLES_IN_USE
```

```ts
RestaurantType = 'restaurant' | 'imbiss'

RestaurantSettings = {
  type: RestaurantType,
  tablesEnabled: boolean,
  pickupEnabled: boolean,
  onlinePickupPaused: boolean,   // (#160)
}
```

- `PATCH` changes only the fields it is sent. Changing `type` never changes the switches.
- Switching both off is `400 VALIDATION`, with a message for each switch in the request under `details.fields`.
- Switching tables off while a table session is live (`open` or `paying`) is `409 TABLES_IN_USE`.
- A restaurant stored without these fields reads as `{ type: 'restaurant', tablesEnabled: true, pickupEnabled: false, onlinePickupPaused: false }`.
- `onlinePickupPaused` (#160) stops guests from starting online Pickups, and nothing else: counter orders, tables and online Pickups already started carry on. It stays until someone changes it back, also when pickup is switched off and on. Registration starts with it off.
- `POST /auth/register` takes an optional `type`. `imbiss` starts with pickup on and tables off; `restaurant`, or no type, with tables on and pickup off. An unknown type is a 400.
- While tables are off no table session opens: `POST /auth/table/:qrCode` answers `409 TABLES_DISABLED`, and so does the ack of a staff `order.create` with a `tableId`.
- **Outside Opening Hours guests cannot order for themselves**, at a table either. Scanning a table with no live session opens none: `POST /auth/table/:qrCode` answers `409 RESTAURANT_CLOSED` with `details.nextOpensAt`. A table with a live session is joined as always, and its guests see the bill, pay and call a waiter, but their `order.create` and `order.update` fail with `RESTAURANT_CLOSED` (see [`PROTOCOL.md`](../src/realtime/PROTOCOL.md)). Staff orders, at a table or the counter, are never refused for it.

| Code | HTTP | When |
|---|---|---|
| `TABLES_IN_USE` | 409 | switching tables off while a table session is live |
| `TABLES_DISABLED` | 409 | scanning a table's QR code, or staff ordering on a table, while tables are off |
| `PICKUP_DISABLED` | 409 | staff entering a counter order (#155), or a guest starting an online Pickup (#157), while pickup is off; Pickups already placed continue |
| `PICKUP_UNAVAILABLE` | 409 | (#152) staff entering a counter order, or a guest starting an online Pickup, while the server cannot take Pickups: its database still has the index from before Pickups (`README.md` → Migrations). Nothing the restaurant can change; tables work, and so do Pickups already placed. It ends by itself once the migration ran |
| `ONLINE_PICKUP_PAUSED` | 409 | a guest starting an online Pickup while `onlinePickupPaused` is on (#160) |
| `RESTAURANT_CLOSED` | 409 | a guest starting an online Pickup (#160), scanning a table without a live session, or placing or changing a table's order, outside Opening Hours; `details.nextOpensAt`, `null` when there is no next opening |

## TSE (owner, admin)

```
GET  /tse          -> 200 TseStatus
POST /tse/setup    -> 200 TseStatus
                   -> 422 RESTAURANT_DETAILS_MISSING
                   -> 502 TSE_SETUP_FAILED          (calling again resumes)
GET  /tse/failed   -> 200 { items: FailedSignature[] }   // newest first
POST /tse/failed/:kind/:id/retry -> 200 { status: SignatureStatus }
```

```ts
TseStatus = { active: bool, tssSerial?, clientId?, setupAt?, failedSignatures: int }

FailedSignature = {
  kind: 'PAYMENT' | 'ORDER' | 'REFUND',   // REFUND (#161): `id` is the Refund's, `amountCents` is negative, `at` is its refundedAt
  id,
  tableNumber: number | null,
  billKind: 'table' | 'pickup',        // the bill's kind (#156); `kind` here is the signature's
  pickupNumber: number | null,
  at,
  amountCents,
  error,
  retryCount,
}
```

## Payments (any staff)

```
POST /sessions/:id/payments
  { method: 'CASH' | 'CARD_TERMINAL', clientPaymentId: string, expectedTotalCents: int }
  -> 201 Payment
  -> 200 Payment                         same clientPaymentId again (replay)
  -> 400 VALIDATION                      clientPaymentId starts with `cs_` or `pi_` (Stripe's ids, kept for ONLINE and CARD_READER)
  -> 409 BILL_PAID
  -> 409 BILL_CHANGED { totalCents }     a new order or cancel changed the total
  -> 409 SESSION_CLOSED                  a Pickup that was discarded (#155)
  -> 412 TSE_NOT_ACTIVE
  -> 422 BILL_EMPTY                      total is 0: close the table instead
  -> 404

GET /sessions/:id/bill (existing)  + payment: Payment | null
GET /sessions/:id/receipt-token    guest of this session (also closed) or staff; 60/min per IP
  -> 200 { receiptToken }            the bill has a Payment (any method)
  -> 202 { status: 'PAYING' }        session is paying: online or card reader payment in progress
  -> 404                             no payment and not paying
GET /staff/board (existing)        sessions[] + payment: Payment | null   (PROTOCOL 2.4)
```

```ts
Payment = {
  id,
  sessionId,
  method,
  amountCents,
  paidAt,
  receiptToken,
  signature: { status: SignatureStatus },
}
```

**Bill lock:** `order.create`, `order.update` and ticket cancel on a paid bill fail with `BILL_PAID`.

## Paying a Pickup (#155)

A Pickup's order is **held** until it is paid (see [`PROTOCOL.md` → Pickups](../src/realtime/PROTOCOL.md#pickups)). Its bill is read and paid through the same paths as a table's:

- `GET /sessions/:id/bill` shows the held order and its total, with `held: true` on the order.
- Recording the Payment, whatever its method, **releases** the order in the same transaction: the Pickup Number is assigned, the items sold are counted, and the order and the Payment wait for their signatures. If any of it fails, nothing is recorded.
- For a Pickup, the `201` and `200` of `POST /sessions/:id/payments` have `pickupNumber: number` next to the `Payment` fields: the number to tell the guest. A table's have no such field. A replay answers with the same number and releases nothing again.
- A payment and a discard at the same moment never both succeed: the later one gets `SESSION_CLOSED` or `BILL_PAID`. A payment racing an edit gets `BILL_CHANGED` when the total changed.
- The Pickup closes by itself once every ticket that is not cancelled is `served`; nobody has to call `/close`, and while a ticket is unfinished it is refused with `PICKUP_IN_PROGRESS` (#152).
- A counter order that costs nothing is refused with `BILL_EMPTY` when it is entered or edited (#152), as an online one is when it starts.
- An unpaid Pickup is ended by discarding its order (`order.cancel`). `/close` on it is `BILL_UNPAID`; an owner or admin giving an `unpaidReason` discards it.

**On a Card Reader (#156)** a held Pickup is paid like a table's bill (see [Card reader payments](#card-reader-payments-stripe-terminal)), with the same requests, answers and events:

- Sending it to the reader releases nothing. Only the captured payment does, once, however often Stripe reports it: `pickup.updated` with the `pickupNumber`, `order.created`, then `bill.paid`.
- While the reader waits, `order.update` and `order.cancel` of the held order are `BILL_FROZEN`; cancel the card reader payment first. Staff can still record cash or Card Terminal, which ends it, and an owner or admin can close with an `unpaidReason`, which discards the Pickup. If the card already went through, the Payment is recorded and the close answers `PICKUP_IN_PROGRESS`: the order was just released.
- A decline, a cancel or an expiry opens the bill again with the order still held, so it can be retried, changed, paid another way or discarded. After a change, Retry needs the new total.
- A card that goes through for a Pickup that was discarded meanwhile is released, never charged.

`GET /orders` and `GET /orders/:id` (staff) give each `Order` with `kind` and `pickupNumber` added; the table is still its `tableId`. Orders on the board and in events don't have them: their session does.

A held order, and one that was discarded, is not in `GET /orders`, `GET /orders/:id`, `/statistics`, a menu item's items-sold count, the board's `recentlyClosed`, or anything the TSE signs.

## Online Pickups (public, no auth, #157)

A guest orders from the restaurant's public address and pays before anyone prepares anything ([ADR-0011](adr/0011-pickups-are-paid-before-the-kitchen-sees-them.md)). The menu for the page is the existing public `GET /r/:slug/menu-items`.

```
GET  /r/:slug/pickup
  -> 200 PickupAvailability               whether a guest can start one now; ask before a cart is filled
  -> 404 NOT_FOUND                        unknown slug, or the restaurant is inactive

POST /r/:slug/pickups  { clientOrderId: uuid, guestName: string, items: [{ productId, quantity, notes? }],
                          checkout?: CheckoutKind }        (#168) see The Checkout: hosted or in the app; default 'hosted'
  -> 201 PickupCheckout                   started; send the browser to url
  -> 200 PickupCheckout                   the same clientOrderId again: the same Pickup, never a second one;
                                          paid: true also when Stripe took the payment and its webhook is still to come (#152)
  -> 400 VALIDATION { fields }            guestName is required, 1–60 characters after trimming; items as in order.create;
                                          clientOrderId already used by another kind of order; checkout is not a CheckoutKind
  -> 404 NOT_FOUND                        unknown slug, or the restaurant is inactive
  -> 409 PICKUP_DISABLED                  the restaurant does not offer pickup
  -> 409 PICKUP_UNAVAILABLE               the server cannot take Pickups at the moment (#152); nothing was started or paid
  -> 409 ONLINE_PICKUP_PAUSED             the restaurant paused online Pickups (#160)
  -> 409 RESTAURANT_CLOSED { nextOpensAt }   outside its Opening Hours (#160); nextOpensAt as in PickupAvailability
  -> 409 OUT_OF_STOCK { productIds }      every item that is sold out or no longer on the menu
  -> 409 ONLINE_PAYMENT_UNAVAILABLE       it cannot take online payments now (Payout Account, the owner's switch, TSE, Stripe not configured)
  -> 409 SESSION_CLOSED                   this clientOrderId's Pickup ended unpaid (expired or abandoned): send a new clientOrderId
  -> 422 BILL_EMPTY                       the total is 0
  -> 409 BILL_PAYING_ONLINE               this clientOrderId's payment is still being processed (see Abandoned, below): don't start another
  -> 429 RATE_LIMITED { retryAfterMs }    too many new checkouts from this client at this restaurant (#160)
  -> 502 PAYMENT_PROVIDER_ERROR           Stripe failed; send the same clientOrderId again
  -> 503 STRIPE_NOT_CONFIGURED            (#168) only with checkout 'in_app': the server has no publishable key; nothing was started
```

```ts
PickupAvailability = {
  available: bool,
  reason: 'PICKUP_DISABLED' | 'PICKUP_UNAVAILABLE' | 'ONLINE_PAYMENT_UNAVAILABLE' | 'ONLINE_PICKUP_PAUSED' | 'RESTAURANT_CLOSED' | null,
                                // the first that applies, in this order; null when available. More reasons may follow.
  nextOpensAt: string | null,   // (#160) when the restaurant next opens; only with RESTAURANT_CLOSED, null otherwise
}

PickupCheckout = {
  pickupToken: string,          // 32 hex characters; the only key to this Pickup, so keep it out of logs and shared pages
  paid: bool,                   // true: go to the status page; url and expiresAt are null
  url: string | null,           // the Checkout: Stripe's page, or this Pickup's own Checkout page in the guest app
  expiresAt: string | null,     // about 30 min after the start
  totalCents: int,
  stripeFields?: StripeFields | null,   // (#168) only when the request said checkout 'in_app'; null when paid, and for a hosted Checkout
}
```

- **Prices come from the menu.** A price in the request is ignored. Show `totalCents` if it differs from the cart's.
- **One `clientOrderId` per attempt.** Repeat it after a double tap, a lost connection or a `502`: it answers the same checkout, or starts Stripe's again if that never finished. Stripe is asked how that checkout stands (#152): one the guest has finished is never handed out again, but answers `paid: true`, or `BILL_PAYING_ONLINE` while the payment is processed. If Stripe can't be asked, the answer is the same `url`; a finished checkout can't be paid twice there. The items and name of a repeat are not read, so a changed cart needs a new `clientOrderId`. Neither is its `checkout` (#168): the Checkout stays the kind it was started as (see [The Checkout](#the-checkout-hosted-or-in-the-app-168)).
- **Back from Stripe's hosted page.** Both addresses are the Pickup's status page: `${GUEST_APP_URL}/r/:slug/pickup/:pickupToken?payment=return` after paying, `...?payment=cancelled` after going back. On `cancelled`, call `POST /pickups/:pickupToken/cancel` (Following a Pickup, below) and follow its answer.
- **Paid** means Stripe's webhook recorded the Payment, on the restaurant's own Payout Account, with a Receipt, in the same way as at a table. That releases the order, once, however often or concurrently Stripe reports it (Paying a Pickup, above).
- **Until then it is invisible to staff:** not on the board, in events, order history, statistics or items-sold counts, not signed, without a Pickup Number; every `/sessions/:id/…` route answers staff `404` for it.
- **Abandoned (#158).** A Pickup that is not paid closes when the guest cancels it, when its checkout expires, or when a delayed payment fails. A sweep closes the expired ones where the other jobs run (`ENABLE_JOBS=true`, within a minute), so it needs neither the guest nor Stripe's webhook. It is never opened again: trying again is a new Pickup with a new `clientOrderId`.
- **The payment is checked first.** A Pickup closes only once Stripe says its checkout can no longer be paid. If the guest has paid, that Payment is recorded and the order released instead. If Stripe can't be asked, the Pickup stays as it is and is tried again.
- **Delayed payment methods:** while Stripe says the payment is processing, the Pickup waits, also past `expiresAt`. It is released when the payment succeeds and abandoned when it fails. Should Stripe's event about the failure never arrive, the Pickup is abandoned when the guest cancels or, once `expiresAt` has passed, by the sweep, which both read the payment's own state from Stripe (#152); as long as Stripe can still complete it, it waits.
- Money that still arrives for an abandoned Pickup is a [Late Payment](#late-payments-owner-admin) with reason `SESSION_CLOSED`: refunded in full, once, and it never releases the order.
- One whose payment was given back as a Late Payment while it still waited (#152) is abandoned too, with its `latePaymentRefund`, as soon as its status is read, the guest cancels, Stripe repeats its event or the checkout expires.
- **Paid but not releasable (#152).** If the server cannot release a paid Pickup, the money is not given back: the Pickup stays `awaiting_payment` and Stripe repeats its event until the release works.
- An abandoned Pickup stays invisible to staff for good. Only the refund of a Late Payment shows, to staff and in the owner's list.
- A checkout already started is honoured when pickup is switched off or paused, the restaurant closes, or an item sells out meanwhile.
- **Opening Hours (#160)** are the Restaurant Profile's, in the restaurant's timezone. A range is open from its `open` up to, not including, its `close`; one that closes before it opens runs past midnight. A restaurant with no Opening Hours at all is never closed. On a day the clocks change, a range starts and ends the first time the clock shows that time or, when it is skipped, a later one. `nextOpensAt` is an instant: show it in the restaurant's timezone (`timezone` in `GET /r/:slug/profile`).
- **Rate limit (#160).** 30 new checkouts in 15 minutes for each client address and restaurant, enough for several guests on one Wi-Fi. Repeats of a `clientOrderId` that started a Pickup never count and are never limited; refused requests don't count. After a `429` the same `clientOrderId` can be sent again once `details.retryAfterMs` has passed.

## Following a Pickup (public, no auth, rate-limited, #159)

The guest follows an online Pickup from its status page. The `pickupToken` is the only key, as the `receiptToken` is for a Receipt: no slug, no sign-in, and nothing about any other order. Its holder can read the Pickup, cancel it before it is paid, and pay it (#168).

```
GET  /pickups/:pickupToken
  -> 200 PickupStatus                     also after the Pickup closed
  -> 404 NOT_FOUND                        no such Pickup
  -> 429 RATE_LIMITED

GET  /pickups/:pickupToken/checkout       (#168) the Checkout that is running; never starts, renews or ends one
  -> 200 RunningCheckout                  also when there is none; see The Checkout
  -> 404 NOT_FOUND
  -> 429 RATE_LIMITED
  -> 503 STRIPE_NOT_CONFIGURED            an in-app Checkout is running, but the server has no publishable key any more

POST /pickups/:pickupToken/guest-token
  -> 200 { token }                        a read-only guest token for the socket, valid 4 h
  -> 404 NOT_FOUND
  -> 409 SESSION_CLOSED                   the Pickup is over, nothing more will happen: read the status
  -> 429 RATE_LIMITED

POST /pickups/:pickupToken/cancel           the guest gives up paying; no body, safe to repeat (#158)
  -> 200 PickupCancellation               where the Pickup stands now: abandoned, or paid after all
  -> 404 NOT_FOUND
  -> 409 BILL_PAYING_ONLINE               a delayed payment is still being processed; nothing changed
  -> 429 RATE_LIMITED
  -> 502 PAYMENT_PROVIDER_ERROR           Stripe failed; nothing changed. Try again, or let the checkout expire
```

```ts
PickupStatus = {
  status: 'awaiting_payment' | 'abandoned'                                                // no Payment
        | 'pending' | 'accepted' | 'preparing' | 'ready' | 'served' | 'cancelled',        // paid: the Order's own status
  pickupNumber: number | null,          // null until it is paid
  guestName: string | null,             // null once deleted
  items: [{ title, quantity, refundedQuantity, unitPriceCents, lineTotalCents, notes, station: 'kitchen' | 'bar' }],
                                        // refundedQuantity (#162): how many of `quantity` the guest will not be handed
  tickets: [{ station: 'kitchen' | 'bar', status }],   // the Order's tickets; each item belongs to its station's
  rev: int,                             // the Order's, to compare with events
  totalCents: int,
  receiptToken: string | null,          // GET /receipts/:receiptToken; null until it is paid
  refundedCents: int,                   // (#162) what went back to the guest: the sum of `refunds`, 0 when none
  refunds: [{ amountCents, refundedAt, receiptToken }],   // (#162) oldest first, [] when none; GET /refund-receipts/:receiptToken
  closedAt: string | null,              // set once the Pickup is over
  latePaymentRefund: LatePaymentRefund | null,   // (#158)
}

PickupCancellation = {
  paid: bool,                           // true: the payment went through first, so the order is placed; go to the status page
                                        // false: abandoned, nothing was ordered; go back to the cart
  latePaymentRefund: LatePaymentRefund | null,
}

// Money that arrived after the Pickup was abandoned and was given back in full.
LatePaymentRefund = { amountCents: int, refundedAt: string }
```

- **Status.** `awaiting_payment`: the payment is not confirmed yet; nothing was ordered so far. `abandoned`: it ended unpaid, nothing was ordered; with a `latePaymentRefund`, tell the guest their money came too late and was given back. `pending` and `accepted` are "received", `served` is "handed over". A drink can be `ready` before the food: `tickets` tells them apart, while `status` is the slowest of them.
- **Refunds** (#162). `refunds` has only those that are `done` (see [Refunds](#refunds-161-162-163)), never the reason or who made them. While Stripe has not accepted one, nothing here changes. `quantity`, `lineTotalCents` and the Receipt stay as paid; `totalCents` is the Order's own, so show what was paid from the items and what went back from `refundedCents`. A Pickup refunded in full before it was handed over has the status `cancelled`. If Stripe later reports that the money came back, the refund leaves `refunds` and `refundedCents` until a retry works, while `refundedQuantity` stays: an item with a `refundedQuantity` and no refund to show means that the guest should ask the restaurant.
- While it is `awaiting_payment`, each read also asks Stripe, so a paid Pickup shows as paid even when the webhook is late. If Stripe cannot be asked it stays `awaiting_payment`; read again.
- **Live.** Exchange the token, get a ticket with `POST /ws-ticket` and connect; see [`PROTOCOL.md` → A Pickup's guest](../src/realtime/PROTOCOL.md#a-pickups-guest). The guest token opens the socket and nothing else: every other route answers it `403`, so it can't read or pay a bill.
- Abandoning sends no event to the guest's socket either: while it is `awaiting_payment`, read the status from time to time.
- They share one limit of 120 requests a minute per IP, so several guests on the same Wi-Fi fit.
- **Names are deleted.** A Pickup's guest name, online or from the counter, is deleted 30 days after the Pickup closed; for one that never closed, 30 days after it was opened. `guestName` is then `null` everywhere. The Pickup Number, the order, the Payment, the Receipt and everything signed stay as they are.

## Refunds (#161, #162, #163)

An owner or admin gives the money of a paid **Pickup** back. A **Refund** (see `GLOSSARY.md`) is a record of its own; the Payment and its Receipt never change ([ADR-0012](adr/0012-a-refund-is-its-own-signed-record.md)). It is not a [Late Payment](#late-payments-owner-admin).

```
POST /sessions/:id/refunds  { reason: string, clientRefundId: string, lines?: RefundRequestLine[] }
                                                                            owner, admin; bar, kitchen, guest → 403
  -> 201 Refund                          for ONLINE and CARD_READER look at its status: it can also be 'pending' or 'failed'
  -> 200 Refund                          same clientRefundId again (replay), as it is now: nothing happens twice
  -> 400 VALIDATION                      reason missing, blank or over 500 characters; clientRefundId missing, over 100 characters, or used for another bill;
                                         lines empty, a quantity that is not a whole number of at least 1, or an item that is named twice or is not on this bill (#163)
  -> 409 REFUND_UNAVAILABLE { reason }   'TABLE_BILL': only Pickups are refunded
                                         'PAYMENT_METHOD': paid ONLINE or by CARD_READER, but the restaurant has no Payout Account to refund it from
  -> 409 BILL_UNPAID                     the Pickup is not paid; discard it instead
  -> 409 NOTHING_TO_REFUND               everything is refunded already, or being refunded; or all that is left was free
  -> 409 NOTHING_TO_REFUND { lines: [{ productId, quantityLeft }] }
                                         (#163) less is left of these items than was asked for; nothing was refunded. Read the bill again
  -> 503 STRIPE_NOT_CONFIGURED           ONLINE and CARD_READER only; nothing was saved
  -> 404

POST /sessions/:id/refunds/:refundId/retry   (no body, #162)                owner, admin; bar, kitchen, guest → 403
  -> 200 Refund                          as it is afterwards: 'done', 'pending' or again 'failed'
  -> 409 NOTHING_TO_REFUND               a newer Refund has its items, or some of them
  -> 503 STRIPE_NOT_CONFIGURED
  -> 404

GET /restaurant/refunds/attention       (#162)                             owner, admin; bar, kitchen → 403
  -> 200 { items: RefundNeedingAttention[] }     newest first, at most 100

GET /sessions/:id/bill (existing)  + refunds: Refund[] | GuestRefund[]      oldest first; [] when there are none
```

```ts
RefundRequestLine = { productId, quantity: int }   // (#163) of the order's items; quantity from 1 to what is left

Refund = {
  id,
  sessionId,
  paymentId,
  status: RefundStatus,                 // where the money is; always 'done' for CASH and CARD_TERMINAL
  method: PaymentMethod,                // the Payment's
  lines: [{ productId, title, quantity, unitPriceCents, lineTotalCents, vatRate }],
  amountCents,                          // positive: what was given back
  reason,
  refundedBy: string | null,            // employee id
  createdAt,
  refundedAt: string | null,            // when it first became 'done', and so took effect; stays when it fails afterwards
  receiptToken,                         // its own; opens GET /refund-receipts/:receiptToken once 'done'
  signature: { status: SignatureStatus, waitsFor?: 'PAYMENT' } | null,   // null until it took effect: only then is it signed
                                        // waitsFor (#152): only there while the signature waits for the Payment's own
  pendingReason: 'PROCESSING' | 'INSUFFICIENT_BALANCE' | 'UNCONFIRMED' | null,   // (#162) null unless 'pending'
  failure: { reason: RefundFailureReason, message, failedAt } | null,            // (#162) null unless 'failed'
}

RefundFailureReason = 'INSUFFICIENT_BALANCE' | 'CARD_LOST_OR_STOLEN' | 'CARD_EXPIRED_OR_CANCELLED' | 'DECLINED'
                    | 'DISPUTED' | 'ALREADY_REFUNDED' | 'CANCELLED' | 'REFUSED' | 'OTHER'

RefundNeedingAttention = Refund + { tableNumber: null, kind, pickupNumber, guestName }   // which bill it is (#156)

GuestRefund = Refund without reason, refundedBy, signature, pendingReason and failure; only those that took effect
```

- Without `lines` the request refunds the whole Bill: every item that is not refunded yet. With `lines` (#163) it refunds just those items and quantities, all of them or, when one cannot be, none. The server works the amount out from the prices and VAT Rates that were paid; an amount is never sent.
- **What is left** of an item (#163) is its `quantity` minus the quantities in the `lines` of the bill's `refunds`, not counting a Refund that is `failed` with `refundedAt: null`. An order's `refundedQuantity` is not enough: it leaves out `pending` Refunds, which have their items reserved. The amount to show before confirming is the sum of `unitPriceCents` × quantity.
- **Signed after its Payment** (#152): the TSE never gets a Refund's negative receipt before the positive one of its Payment. While the Payment is unsigned, `PENDING` or `FAILED`, the Refund's signature carries `waitsFor: 'PAYMENT'`; it is not tried, does not fail and is not in `GET /tse/failed` (the Payment is, if it failed). Once the Payment is signed, also by a retry from that list, the Refund is signed by itself and `refund.updated` tells it. A Payment recorded without any signature (before the TSE) holds nothing up. The Refund itself, its receipt and the tickets do not wait.
- **Several partial Refunds** (#163) are allowed until nothing is left, each with its own amount, signatures and receipt. Together they never exceed what was paid, for an item or in total. Refunding the last items has the same result as one full Refund.
- A Refund gives money back, so items that were free can be refunded together with others, but not alone.
- `CASH` and `CARD_TERMINAL`: ask staff to confirm that the money was given back, then send the request. The Refund is `done` at once.
- `ONLINE` and `CARD_READER` (#162): see [Money that Stripe sends back](#money-that-stripe-sends-back-162).
- Two requests at the same moment never refund the same item twice: with the same `clientRefundId` both get the one Refund, with different ones the later gets `NOTHING_TO_REFUND` when too little is left for it. Make the id once per dialog, so a double click or a retry is a replay. A replay answers with the Refund that was made first, also when the request now names other `lines`: show what the answer says.
- Refunded quantities come off the tickets. A ticket with nothing left on it that is not handed over (`served`) is cancelled, also while it is being prepared, with the `cancelReason` "Refunded"; one with something left goes on as it was. Served tickets stay `served`. The Pickup closes when nothing is left to hand over: when it is refunded in full, when the rest is handed over, or at once when the rest was handed over before. One that is closed already can still be refunded.
- An order's `items` have `refundedQuantity`, its `totalCents` leaves refunded items out, and a `Session` has `refundedCents` (see [`PROTOCOL.md`](../src/realtime/PROTOCOL.md#order)). The owner's `reason` is shown to staff only, never to the guest.
- The TSE signs a correcting `Bestellung` and a negative `Kassenbeleg` for each Refund, with only what that Refund gave back; Refunds that come before the order's own `Bestellung` was signed share one correction. The Refund stands whether or not that works; a failure is in `GET /tse/failed`, the `Kassenbeleg` as kind `REFUND` and the correction as kind `ORDER`, and is retried there.
- **Statistics:** a Refund comes off the sale it belongs to, so off the day of the order (or of the Payment, for sales by payment method), not off the day the money was given back. Refunded items do not count as sold; an order or Payment refunded in full is no longer counted at all.

### Money that Stripe sends back (#162)

A Refund of an `ONLINE` or `CARD_READER` Payment goes back to the guest's card, from the restaurant's Payout Account and with the platform fee returned in proportion. It is saved as `pending` before Stripe is asked, and it reserves its items. The request answers with what Stripe said:

- **`done`**: Stripe accepted it. Only now does it take effect: tickets, sales, signatures, `bill.refunded`, receipt.
- **`pending`**: nothing has changed on the order yet, and nothing is signed. `pendingReason` is `UNCONFIRMED` when Stripe's answer never came (a timeout, an outage, a crash), so nobody knows yet whether the money left; `PROCESSING` when Stripe is still working on it; `INSUFFICIENT_BALANCE` when it waits for money on the Payout Account. The server keeps asking Stripe and also listens to its webhook, so it becomes `done` or `failed` by itself, with a `refund.updated`. Don't offer to refund again; retrying only asks Stripe now instead of later.
- **`failed`**: no money went back. `failure.message` is an English sentence for staff. If it never took effect (`refundedAt` is `null`), nothing was cancelled or signed, and its items are free again: retry it, or make a new Refund. A failed Refund with an item that a newer one took is over and is not listed any more.

**Failed after it was done.** Stripe can accept a refund and report days later that the card's bank sent the money back. The Refund is then `failed` with `refundedAt` still set. It stays in effect: the items stay off the order and the sales, both signatures and the receipt stay as they are, and nothing more is signed, because the restaurant still owes the guest that money ([ADR-0012](adr/0012-a-refund-is-its-own-signed-record.md)). Its items are not free for another Refund. Only a retry sends the money again; when that works it is `done` again, and `bill.refunded` is not repeated. The guest sees it with `status: 'failed'` too, so say that the money did not arrive, not that it was refunded.

**Retry** works on a `failed` Refund and, to check at once, on a `pending` one. On a `done` one it changes nothing. A double click asks Stripe once. Whatever the order of answers, timeouts, webhooks and retries, the money of one Refund goes back at most once.

**Refunds that need attention** are the `pending` ones and the `failed` ones that can be retried, across all bills. A `failed` one stays in the list until a retry works or a newer Refund takes its items. Failed signatures are in `GET /tse/failed`, not here.

### The refund's own receipt (public, no auth, rate-limited)

```
GET /refund-receipts/:receiptToken -> 200 RefundReceipt | 404      404 also until the Refund took effect
```

```ts
RefundReceipt = {
  restaurant,                          // as on the Receipt
  receiptNumber: number | null,        // the TSE transaction number of the Refund; null until it is signed
  originalReceiptNumber: number | null,   // the Receipt Number of the Payment it gives back; null until that is signed
  pickupNumber: number | null,
  lines, totalsByVat, totalCents,      // as on the Receipt, only what was refunded; all amounts positive
  method,
  paidAt,                              // of the Payment
  refundedAt,
  signature,                           // as on the Receipt
}
```

The page must say that it is a refund: the TSE signed the same amounts as negative.

| Code | HTTP | When |
|---|---|---|
| `REFUND_UNAVAILABLE` | 409 | this bill cannot be refunded; `details.reason` is `TABLE_BILL` or `PAYMENT_METHOD` |
| `NOTHING_TO_REFUND` | 409 | every item of the bill, or too many of an item that was asked for, is refunded already or being refunded; `details.lines` says what is left when items were named |

### Realtime (PROTOCOL v2.8)

```ts
bill.refunded   { sessionId, refundId, amountCents, refundedCents, receiptToken }   // staff room + session room; once, when a Refund takes effect
refund.updated  { refund: Refund }                                                  // staff room only; on every change: pending, done, failed, signed, or signing failed
```

## Closing a table

```
POST /sessions/:id/close (existing)          -> 409 BILL_UNPAID when the bill is above 0 and unpaid
POST /sessions/:id/close { unpaidReason }    owner/admin only: closes anyway, reason stored
                                             -> 409 PICKUP_IN_PROGRESS a paid Pickup with a ticket that is not finished (#152)
```

A paid **Pickup** closes by itself once every ticket is served or cancelled, or it is refunded in full. Until then `/close` answers `PICKUP_IN_PROGRESS`, whoever asks and with or without an `unpaidReason`: hand it over, or refund it. An unpaid Pickup is discarded as before (Paying a Pickup), and tables close as before, also with unfinished tickets.

## Receipt (public, no auth, rate-limited)

```
GET /receipts/:receiptToken -> 200 Receipt | 404
```

```ts
Receipt = {
  restaurant: { name, legalName, address, taxNumber?, vatId? },
  receiptNumber: number | null,        // the TSE transaction number (ADR-0007); null until the payment is signed
  tableNumber?,                        // absent when the bill has no table
  kind: 'table' | 'pickup',            // (#156)
  pickupNumber: number | null,         // a Pickup's number, next to the receiptNumber and never in its place
  servicePeriod: { start, end },       // first order not wholly cancelled → paidAt
  lines: [{ title, quantity, unitPriceCents, lineTotalCents, vatRate }],  // merged by item + unit price + VAT rate across the bill (a rate change mid-visit gives two lines, each taxed right)
  totalsByVat: [{ vatRate, netCents, vatCents, grossCents }],
  totalCents,
  method,
  paymentDetails?: {                   // ONLINE (below) or CARD_READER (CardPresentDetails, see Card reader payments), kept from Stripe when the payment was recorded; absent if Stripe could not be read
    type,                              // Stripe's payment method type: card, paypal, klarna, sepa_debit, ...
    brand?, last4?, funding?,          // cards only (funding: credit | debit | prepaid | unknown)
    wallet?,                           // apple_pay | google_pay | link | ..., cards only
    authorizationCode?,                // cards only, when the network gave one
    transactionId?,                    // the Stripe PaymentIntent id
    authorizedAt?,
  },
  paidAt,
  signature: {
    status: SignatureStatus,
    txNumber?, timeStart?, timeEnd?, value?,
    counter?, tssSerial?, clientSerial?, qrCodeData?,
  },
}
```

## Realtime (PROTOCOL v2.3)

Sent to the staff room and the session's room unless noted.

```ts
bill.paid          { sessionId, paymentId, receiptToken, method, totalCents }
payment.signed     { paymentId, receiptToken }
payment.signFailed { paymentId }          // staff room only
```

## Online payments (Stripe)

The guest pays the whole **Bill** online through Stripe; the money goes to the restaurant's **Payout Account** ([ADR-0006](adr/0006-online-payments-go-to-the-restaurants-own-stripe-connect-account.md)). Only the Stripe webhook records an online Payment; neither the guest's device nor the frontend ever does. API tickets: #61 (Payout Account), #62 (switch, `canPayOnline`), #63 (start, freeze), #64 (webhook), #65 (Late Payment refund), #66 (unfreeze).

Every route here answers 503 `STRIPE_NOT_CONFIGURED` when the server has no Stripe secret key.

### Payout Account (owner only; admin, bar, kitchen, guest → 403)

```
POST  /restaurant/payout-account  -> 200 { url }          // Stripe-hosted onboarding; send the browser there
GET   /restaurant/payout-account  -> 200 PayoutAccount
PATCH /restaurant/payout-account  { onlinePaymentsEnabled: bool } -> 200 PayoutAccount | 400 VALIDATION | 409 PAYOUT_ACCOUNT_MISSING
```

```ts
PayoutAccount = { connected: bool, chargesEnabled: bool, detailsSubmitted: bool, onlinePaymentsEnabled: bool }
// connected:        a Payout Account was created (onboarding started)
// detailsSubmitted: the owner has nothing left to fill in; Stripe may still be reviewing
// chargesEnabled:   Stripe made card payments active; online payments can run
// onlinePaymentsEnabled: the owner's switch, default true
```

Stripe sends the owner back to the dashboard:

- `return_url` = `${DASHBOARD_URL}/admin/kasse?payout=return`: the owner left or finished the form. Read `GET` again; Stripe may still be reviewing.
- `refresh_url` = `${DASHBOARD_URL}/admin/kasse?payout=refresh`: the link expired. `POST` again for a fresh link and redirect; the same account is reused.

Until `chargesEnabled`, every `GET` reads the account from Stripe, so the status is current when the owner comes back. After that, Stripe's Accounts v2 events keep it current: create an event destination with **thin** payloads for the `v2.core.account[requirements].updated` and `v2.core.account[configuration.merchant].capability_status_updated` events, pointing at `POST /api/v1/webhooks/stripe/accounts`, and put its signing secret in `STRIPE_ACCOUNT_WEBHOOK_SECRET`.

### The bill

```
GET /sessions/:id/bill (existing)  + canPayOnline: bool
```

`canPayOnline` is true only when the Payout Account has `chargesEnabled`, `onlinePaymentsEnabled` is on, the TSE is active, the session is `open` and has a table (Stripe sends the guest back to the table's page), the bill is unpaid with `totalCents > 0`, and Stripe is configured. Guests see nothing else about the Payout Account.

**Frozen bill:** while a guest is paying online, or staff take a card reader payment, the session's `status` is `paying` (see **Bill** in `GLOSSARY.md`). New orders and ticket cancels fail with 409 `BILL_FROZEN`; staff can still move tickets forward.

### The Checkout: hosted or in the app (#168)

The **Checkout** (see `GLOSSARY.md`) is Stripe's hosted page, or our own page in the guest app with Stripe's fields in it ([ADR-0013](adr/0013-guests-pay-on-our-own-checkout-with-stripes-fields.md)). Both are served side by side, for a table's Bill and for an online Pickup. The client says which one it wants when it starts the payment: `POST /r/:slug/pickups` and `POST /sessions/:id/online-payment` take an optional `checkout`.

```ts
CheckoutKind = 'hosted' | 'in_app'      // in the request; 'hosted' when left out

// What Stripe's browser library needs to show the fields. In no event, and never to be logged or put in an address.
StripeFields = {
  clientSecret: string,                 // the Checkout Session's
  stripeAccountId: string,              // the restaurant's Payout Account: the library's `stripeAccount` option
  publishableKey: string,               // Plate Vista's; always use this one, it belongs to the same Stripe mode as the Checkout
}

RunningCheckout = {
  state: 'open' | 'confirming' | 'expired' | 'paid' | 'none' | 'over',
  checkout: {                           // only when `open`, null otherwise
    url: string,
    expiresAt: string,
    totalCents: int,
    stripeFields: StripeFields | null,  // null: it is a hosted one, go to url
  } | null,
}
```

- **Without `checkout`, or with `'hosted'`, every answer is as it was before**, with no new field.
- **With `'in_app'`** the answer also has `stripeFields`. When it is `null` and there is a `url`, the Checkout that runs is a hosted one: go to its `url`.
- **`url` is always present** while there is a Checkout to pay on. For an in-app one it is its page in the guest app, for clients that did not ask for it too, so they get somewhere they can pay:
  - a Pickup's: `${GUEST_APP_URL}/r/:slug/pickup/:pickupToken/checkout`
  - a table's: `${GUEST_APP_URL}/r/:slug/t/:qrCode/checkout`
- **That page is also the only return address** (Stripe's `return_url`): a payment method that leaves the page, such as PayPal or a bank's confirmation, comes back to exactly this address, whether or not the guest paid. Nothing in it says how it went: read the running Checkout. There is no `?payment=return` or `?payment=cancelled`.
- **One payment, one Checkout.** Whoever starts again while one runs gets that one, of the kind it was started as.
- **Going back is the page's to notice:** it calls the same cancel as before, with the same answers. Loading, reloading or returning to the page must not.
- **Everything about the money is the same for both:** freezing, expiry, what counts as paid, delayed payments, cancelling, staff winning and Late Payments.
- **The guest's email:** Stripe requires one to pay on an in-app Checkout. It is collected in Stripe's own fields, or comes from the wallet. The API neither takes nor stores it.
- **Euros only:** an in-app Checkout never offers another currency.
- **Not configured:** without Stripe's publishable key on the server, `'in_app'` answers 503 `STRIPE_NOT_CONFIGURED` and starts and freezes nothing. The hosted Checkout still works. It is not in `canPayOnline` or `PickupAvailability`.

**Reading the running Checkout** is for when the page opens, reloads or is returned to, when its time runs out, and when confirming on Stripe's fields failed or nothing is known of it. Stripe may not tell an open page that its Checkout expired or was cancelled, so the page believes this answer and not what its fields look like: `GET /pickups/:pickupToken/checkout` for a Pickup, `GET /sessions/:id/online-payment` for a table's Bill, for a guest of that session only. It changes nothing: it never starts, renews, freezes or ends a payment. While one is running, Stripe is asked how it stands, and that decides between `open` (still to be paid), `confirming` (finished) and `expired`. If Stripe can't be asked within a few seconds, the answer is `open` until `expiresAt` and `expired` after it: a finished Checkout takes no second payment, and reading again tells more. Answers are never cached (`Cache-Control: no-store`).

| `state` | Meaning | What the page does |
|---|---|---|
| `open` | the guest can pay on `checkout` | show the fields, or go to `url` for a hosted one |
| `confirming` | the guest finished it on Stripe; the Payment is not recorded yet | say that it is being confirmed, never that it is paid; read `GET /pickups/:pickupToken`, or a table's `receipt-token`, until it is |
| `expired` | the time to pay has run out; the Bill opens again, or the Pickup is abandoned, in a moment | say so, but not that nothing was paid or ordered: Stripe may not have been asked. Leaving the page calls the cancel, which asks Stripe first and settles it. A Pickup's `clientOrderId` is kept until it is settled: repeating it answers `paid: true`, `BILL_PAYING_ONLINE`, or `SESSION_CLOSED` once it ended unpaid, and only then a new one is used |
| `paid` | the Payment is recorded | go to the status page or the receipt |
| `none` | no Checkout is running: the Bill is not frozen for an online payment, or Stripe has not made the Checkout yet | start one (a Pickup with the same `clientOrderId`) |
| `over` | the Pickup was abandoned, or the table was closed unpaid | nothing can be paid here any more |

### Paying online (the session's guest, or staff)

```
POST /sessions/:id/online-payment  { checkout?: CheckoutKind }      (#168) the body is optional
  -> 200 { url, expiresAt, stripeFields? }  send the browser to url; expiresAt is at most 30 min away
                                             frozen already: the same Checkout again, for anyone at the table
                                             stripeFields (#168): StripeFields | null, only with checkout 'in_app'
  -> 400 VALIDATION { fields }              (#168) checkout is not a CheckoutKind
  -> 409 ONLINE_PAYMENT_UNAVAILABLE         canPayOnline is false
  -> 409 BILL_PAYING_ONLINE                 (#168) only with checkout 'in_app': the last payment's time is up, but it is still being processed
  -> 502 PAYMENT_PROVIDER_ERROR             Stripe failed; the bill stays open, or frozen when it was the last payment that could not be ended
  -> 503 STRIPE_NOT_CONFIGURED              (#168) also with checkout 'in_app' without a publishable key; the bill stays open
  -> 404                                     a guest token for another session

GET  /sessions/:id/online-payment           (#168) the Checkout that is running; never starts one or freezes the bill
                                             guest of this session only (staff → 403): its answer can be paid with
  -> 200 RunningCheckout                    also when there is none; see The Checkout
  -> 503 STRIPE_NOT_CONFIGURED              also when an in-app Checkout is running without a publishable key
  -> 404                                     a guest token for another session

POST /sessions/:id/online-payment/cancel    guest of this session, owner, admin (bar/kitchen → 403)
  -> 200 { status }                          unfrozen (`open`), or was not frozen (the session's status)
  -> 409 BILL_PAYING_ONLINE                  the guest has just paid; wait for bill.paid
  -> 502 PAYMENT_PROVIDER_ERROR              guest only: Stripe failed; the bill stays frozen until it expires
  -> 404                                     a guest token for another session
```

**A payment whose time is up (#168).** The bill can still be frozen for it while Stripe's webhook is on its way, or when that never arrives. A start with `checkout: 'in_app'` then ends it first, as a cancel does but with `bill.unfrozen` reason `EXPIRED`, and starts a new one; a payment that turns out to be paid is recorded instead. Without `'in_app'` the answer is 409 `ONLINE_PAYMENT_UNAVAILABLE` until the webhook arrives, as before.

Every unfreeze expires the Stripe Checkout Session first, then the session is `open` and `bill.unfrozen` goes out.

Stripe's hosted page sends the guest back to their own table page, so the app finds the guest token there (an in-app Checkout has one return address, above):

- `success_url` = `${GUEST_APP_URL}/r/:slug/t/:qrCode?payment=return`: wait for `bill.paid`, polling `GET /sessions/:id/receipt-token` as a backup (202 `PAYING` = not confirmed yet, 404 = not paid and no longer frozen).
- `cancel_url` = `${GUEST_APP_URL}/r/:slug/t/:qrCode?payment=cancelled`: call `POST /sessions/:id/online-payment/cancel`.

**Staff win:** recording cash or card (`POST /sessions/:id/payments`) or closing the table on a frozen bill unfreezes it first. When the guest has already paid online, the paid Checkout Session is read from Stripe and recorded as the online Payment right there (the webhook may never arrive), so cash answers 409 `BILL_PAID` and close goes ahead; only if Stripe cannot be read then do they answer 409 `BILL_PAYING_ONLINE`. When Stripe cannot be reached, staff still win: the bill unfreezes and the payment or close goes ahead; a guest payment that completes anyway is a Late Payment and is refunded. A close that would fail with `BILL_UNPAID` fails before touching the guest's payment.

**Delayed payment methods** (a bank debit, for example): the guest finishes Stripe Checkout before the money is taken, and the bill stays frozen while Stripe says the payment is processing. Stripe's `checkout.session.async_payment_succeeded` records it like a paid `checkout.session.completed`; `checkout.session.async_payment_failed` unfreezes the bill with `bill.unfrozen` reason `FAILED`. Staff still win while it is processing: recording cash or card or closing the table unfreezes the bill (reason `STAFF_PAYMENT`), and a delayed payment that succeeds afterwards is a Late Payment and is refunded. The guest cancelling a processing payment answers 409 `BILL_PAYING_ONLINE`.

When the webhook records the online Payment (or the server records it after reading the paid Checkout Session from Stripe: on a `receipt-token` poll, an unfreeze, a staff payment or a close), `bill.paid` arrives with `method: 'ONLINE'`, and the Payment, receipt and TSE signing are the same as for cash.

### Late Payments (owner, admin)

A **Late Payment** (see `GLOSSARY.md`) is refunded in full automatically and never becomes a Payment.

```
GET /restaurant/online-payment-refunds?limit=50&before=<refundedAt>
  -> 200 { items: OnlinePaymentRefund[], nextBefore: string | null }   // newest first; limit 1–100, default 50
```

```ts
OnlinePaymentRefund = {
  id,
  sessionId,
  tableNumber: number | null,
  kind: 'table' | 'pickup',            // (#156)
  pickupNumber: number | null,         // null when the Pickup was never paid
  guestName: string | null,
  amountCents,
  reason: 'BILL_ALREADY_PAID' | 'BILL_NOT_FROZEN' | 'SESSION_CLOSED',
  refundedAt,
}
```

### Errors

| Code | Status | When |
|---|---|---|
| `STRIPE_NOT_CONFIGURED` | 503 | the server has no Stripe secret key; or, for an in-app Checkout (#168), no publishable key |
| `ONLINE_PAYMENT_UNAVAILABLE` | 409 | start while `canPayOnline` is false |
| `PAYOUT_ACCOUNT_MISSING` | 409 | switching online payments before onboarding started (`connected: false`) |
| `PAYMENT_PROVIDER_ERROR` | 502 | Stripe failed when starting, or when a guest cancels |
| `BILL_FROZEN` | 409 | order or ticket cancel while the bill is frozen |
| `BILL_PAYING_ONLINE` | 409 | unfreeze, staff payment or close when the guest has just paid online |

### Realtime (PROTOCOL v2.5)

```ts
bill.frozen             { sessionId, expiresAt }                        // staff room + session room
bill.unfrozen           { sessionId }                                   // staff room + session room
online_payment.refunded { refund: OnlinePaymentRefund }                 // staff room only
```

They are the same for both kinds of Checkout (#168), and none has its `url` or its client secret: another guest at the table reads the running Checkout.

## Card reader payments (Stripe Terminal)

Staff send a **Bill**'s payment to a **Card Reader**, and the guest taps or inserts their card there. The API drives the reader server-side and the staff app only watches ([ADR-0008](adr/0008-card-readers-are-server-driven-smart-readers-no-tap-to-pay.md)); the money goes to the restaurant's **Payout Account** ([ADR-0006](adr/0006-online-payments-go-to-the-restaurants-own-stripe-connect-account.md)). The amount is always the bill's total; nobody types it on the reader. Only Stripe's webhook records a card reader Payment, never the staff app.

Every route here answers 503 `STRIPE_NOT_CONFIGURED` when the server has no Stripe keys. **Test mode** means the server runs with Stripe test keys; only then do **Simulated Readers** exist.

**Stripe setup (manual, once per mode, #91):** the connected-accounts webhook destination that already sends `checkout.session.completed` to `POST /api/v1/webhooks/stripe` (signing secret in `STRIPE_WEBHOOK_SECRET`, **snapshot** payloads; see `docs/third-party-apis.md`) must also send these events, in test mode and in live mode:

| Event | Without it |
|---|---|
| `payment_intent.amount_capturable_updated` | an authorized card is captured and recorded only when the server asks Stripe (a `receipt-token` poll, a cancel, a staff payment, a close, or expiry) |
| `payment_intent.payment_failed` | a declined card is not reported; the attempt runs until it expires |
| `terminal.reader.action_failed` | a reader that fails (offline, timed out, cancelled on the reader) is not reported; the attempt runs until it expires |
| `checkout.session.async_payment_succeeded` | a delayed online payment that succeeds is recorded only when the server asks Stripe (a `receipt-token` poll) |
| `checkout.session.async_payment_failed` | a delayed online payment that fails leaves the bill frozen until staff record a payment or close the table |

### Shapes

```ts
CardReader = {
  id,                                   // our id, not Stripe's
  name,                                 // 1–40 characters, trimmed; chosen by the owner or admin
  deviceType,                           // Stripe's device type: 'stripe_s700' | 'stripe_s710' | 'bbpos_wisepos_e' | 'simulated_wisepos_e' | ...
  serialNumber,
  status: 'online' | 'offline',         // as Stripe last reported it, at most 30 s old
  simulated: bool,                      // a Simulated Reader (test mode only)
  busyWith: { sessionId, tableNumber: number | null, kind: 'table' | 'pickup', pickupNumber: number | null, guestName: string | null } | null,   // the bill whose card reader payment it is taking now
  addedAt,
}

CardReaderPayment = {                   // one attempt to take a bill's payment on a reader
  id,
  sessionId,
  reader: { id, name, simulated },
  amountCents,                          // the bill's total when the attempt started
  status: 'IN_PROGRESS' | 'FAILED',     // once paid it is a Payment; once cancelled or expired it is gone
  failure: { reason: PaymentFailureReason, message } | null,   // FAILED only
  startedAt,
  expiresAt,                            // IN_PROGRESS: at most 5 min after startedAt
}

PaymentFailureReason =
  | 'DECLINED'               // the card was declined, no more detail
  | 'INSUFFICIENT_FUNDS'
  | 'LOST_OR_STOLEN_CARD'
  | 'EXPIRED_CARD'
  | 'PROCESSING_ERROR'       // the card network failed; trying again may work
  | 'CANCELLED_ON_READER'    // someone pressed cancel on the reader
  | 'READER_OFFLINE'         // the reader lost its connection during the payment
  | 'OTHER'
// message: one English sentence staff can read as is, e.g. "The card was declined for insufficient funds."
//          The React app may translate by `reason` instead.

BillFreeze = {                          // why the bill is frozen (session status 'paying')
  kind: 'ONLINE' | 'CARD_READER',
  readerName: string | null,            // CARD_READER only
  totalCents,
  expiresAt,
}
```

### Card Readers (owner, admin; bar, kitchen, guest → 403)

```
GET    /restaurant/card-readers
  -> 200 { items: CardReader[], testMode: bool, payoutAccountReady: bool }   // items by name
POST   /restaurant/card-readers  { registrationCode, name }
  -> 201 CardReader
  -> 400 VALIDATION
  -> 409 PAYOUT_ACCOUNT_NOT_READY
  -> 422 RESTAURANT_DETAILS_MISSING      the Stripe Location needs the legal address (GET /restaurant/legal)
  -> 422 CARD_READER_CODE_INVALID
  -> 502 PAYMENT_PROVIDER_ERROR
POST   /restaurant/card-readers/simulated  { name }
  -> 201 CardReader                      simulated: true, status: 'online'
  -> 400 VALIDATION
  -> 409 SIMULATED_READER_LIVE_MODE
  -> 409 PAYOUT_ACCOUNT_NOT_READY
  -> 422 RESTAURANT_DETAILS_MISSING
  -> 502 PAYMENT_PROVIDER_ERROR
DELETE /restaurant/card-readers/:id
  -> 204                                 removed here and at Stripe; the device can be registered again with a new code
  -> 409 CARD_READER_BUSY { tableNumber, kind, pickupNumber, guestName }   it is taking a payment; cancel that first
  -> 404
  -> 502 PAYMENT_PROVIDER_ERROR          the reader stays
```

`payoutAccountReady` is the Payout Account's `chargesEnabled`, so an admin (who cannot read the Payout Account) knows why adding is disabled. `testMode` says whether "Add simulated reader" is shown. The registration code is the one the reader shows on screen (Settings → Generate pairing code). Card reader names need not be unique.

```jsonc
// GET /api/v1/restaurant/card-readers
{
  "items": [
    { "id": "6650c0ffee0000000000a001", "name": "Bar", "deviceType": "stripe_s700", "serialNumber": "STRM26138003393", "status": "online", "simulated": false, "busyWith": null, "addedAt": "2026-11-20T09:12:00.000Z" },
    { "id": "6650c0ffee0000000000a002", "name": "Terrasse", "deviceType": "bbpos_wisepos_e", "serialNumber": "WSC513105011295", "status": "offline", "simulated": false, "busyWith": null, "addedAt": "2026-11-20T09:15:00.000Z" },
    { "id": "6650c0ffee0000000000a003", "name": "Test reader", "deviceType": "simulated_wisepos_e", "serialNumber": "SIMULATED-1", "status": "online", "simulated": true, "busyWith": { "sessionId": "6650c0ffee0000000000b001", "tableNumber": 4, "kind": "table", "pickupNumber": null, "guestName": null }, "addedAt": "2026-11-21T14:00:00.000Z" }
  ],
  "testMode": true,
  "payoutAccountReady": true
}

// POST /api/v1/restaurant/card-readers
{ "registrationCode": "simulated-wpe", "name": "Bar" }
// -> 201 one CardReader as above

// POST /api/v1/restaurant/card-readers/simulated
{ "name": "Test reader" }
// -> 201 one CardReader with "simulated": true, "status": "online"

// DELETE /api/v1/restaurant/card-readers/6650c0ffee0000000000a002   (no body) -> 204, no body

// 409
{ "code": "PAYOUT_ACCOUNT_NOT_READY", "message": "The Payout Account cannot take payments yet." }
{ "code": "SIMULATED_READER_LIVE_MODE", "message": "Simulated readers exist only in test mode." }
{ "code": "CARD_READER_BUSY", "message": "The card reader is taking a payment.", "details": { "tableNumber": 4, "kind": "table", "pickupNumber": null, "guestName": null } }

// 422
{ "code": "CARD_READER_CODE_INVALID", "message": "The registration code is invalid, expired or already used." }
```

### Availability: the pay panel

```
GET /sessions/:id/bill (existing)
  + freeze: BillFreeze | null                        // everyone; null unless the session is 'paying'
  + cardReader: CardReaderAvailability               // staff only; absent for guests
  + cardReaderPayment: CardReaderPayment | null      // staff only; absent for guests
```

```ts
CardReaderAvailability = {
  state: 'OFFERED' | 'DISABLED' | 'HIDDEN',
  reason: CardReaderUnavailableReason | null,   // DISABLED only
  readers: CardReader[],                        // [] when HIDDEN; online and not busy ones can be picked
}

CardReaderUnavailableReason =        // the first that applies, in this order
  | 'PAYOUT_ACCOUNT_NOT_READY'       // the Payout Account cannot take charges yet
  | 'TSE_NOT_ACTIVE'
  | 'BILL_PAID'
  | 'BILL_EMPTY'                     // total is 0
  | 'PAYMENT_IN_PROGRESS'            // the bill is frozen (see `freeze`, and `cardReaderPayment` for a card reader)
  | 'NO_READER_AVAILABLE'            // every reader is offline or busy with another bill
```

- **HIDDEN**: Stripe is not configured, the restaurant has no card readers, or the session is closed. The panel shows no "Card reader" button.
- **DISABLED**: the button is shown greyed out with the reason.
- **OFFERED**: staff pick one of the online, not busy `readers` and start.

`cardReaderPayment` is the bill's current attempt: `IN_PROGRESS` while the bill is frozen for it, or the last `FAILED` one so the panel can show the reason and offer Retry. It is `null` after a cancel, an expiry, a payment or a close; a new start replaces it. Reader status changes have no realtime event; the panel reads the bill again when it opens and after each event below.

```jsonc
// GET /api/v1/sessions/6650c0ffee0000000000b001/bill (staff), extract
{
  "totalCents": 4250,
  "payment": null,
  "canPayOnline": false,
  "freeze": { "kind": "CARD_READER", "readerName": "Bar", "totalCents": 4250, "expiresAt": "2026-11-22T19:05:00.000Z" },
  "cardReader": { "state": "DISABLED", "reason": "PAYMENT_IN_PROGRESS", "readers": [ /* CardReader[] */ ] },
  "cardReaderPayment": {
    "id": "6650c0ffee0000000000c001",
    "sessionId": "6650c0ffee0000000000b001",
    "reader": { "id": "6650c0ffee0000000000a001", "name": "Bar", "simulated": false },
    "amountCents": 4250,
    "status": "IN_PROGRESS",
    "failure": null,
    "startedAt": "2026-11-22T19:00:00.000Z",
    "expiresAt": "2026-11-22T19:05:00.000Z"
  }
}

// the same bill after a decline
{
  "freeze": null,
  "cardReader": { "state": "OFFERED", "reason": null, "readers": [ /* ... */ ] },
  "cardReaderPayment": {
    "id": "6650c0ffee0000000000c001", "sessionId": "6650c0ffee0000000000b001",
    "reader": { "id": "6650c0ffee0000000000a001", "name": "Bar", "simulated": false },
    "amountCents": 4250, "status": "FAILED",
    "failure": { "reason": "INSUFFICIENT_FUNDS", "message": "The card was declined for insufficient funds." },
    "startedAt": "2026-11-22T19:00:00.000Z", "expiresAt": "2026-11-22T19:05:00.000Z"
  }
}
```

### Paying on a card reader (any staff: owner, admin, bar, kitchen; guest → 403)

The same staff who can record cash.

```
POST /sessions/:id/card-reader-payment  { readerId, expectedTotalCents }
  -> 200 CardReaderPayment               IN_PROGRESS; the bill is frozen and the reader asks for the card
                                         the same reader already in progress for this bill: the same attempt again, no new event
  -> 400 VALIDATION
  -> 409 BILL_PAID
  -> 409 BILL_CHANGED { totalCents }
  -> 422 BILL_EMPTY
  -> 409 PAYMENT_IN_PROGRESS { kind: 'ONLINE' | 'CARD_READER', readerName: string | null }
  -> 409 CARD_READER_BUSY { tableNumber, kind, pickupNumber, guestName }
  -> 409 CARD_READER_OFFLINE
  -> 409 CARD_READER_PAYMENT_UNAVAILABLE { reason: 'PAYOUT_ACCOUNT_NOT_READY' | 'TSE_NOT_ACTIVE' }
  -> 502 PAYMENT_PROVIDER_ERROR          the bill stays open
  -> 404                                 session or reader not found

POST /sessions/:id/card-reader-payment/cancel
  -> 200 { status }                      unfrozen (`open`), or nothing was in progress (the session's status)
  -> 409 BILL_PAID                       the card already went through; bill.paid is on its way or arrived
  -> 404

POST /sessions/:id/card-reader-payment/retry  { expectedTotalCents }
  -> 200 CardReaderPayment               IN_PROGRESS again on the failed attempt's reader
  -> 404                                 no FAILED attempt to retry
  -> every error of starting
```

```jsonc
// POST /api/v1/sessions/6650c0ffee0000000000b001/card-reader-payment
{ "readerId": "6650c0ffee0000000000a001", "expectedTotalCents": 4250 }
// -> 200 the CardReaderPayment shown under Availability (IN_PROGRESS)

// 409
{ "code": "CARD_READER_BUSY", "message": "The card reader is taking another table's payment.", "details": { "tableNumber": 7, "kind": "table", "pickupNumber": null, "guestName": null } }
{ "code": "CARD_READER_BUSY", "message": "The card reader is taking another bill's payment.", "details": { "tableNumber": null, "kind": "pickup", "pickupNumber": null, "guestName": "Ada" } }
{ "code": "PAYMENT_IN_PROGRESS", "message": "A payment is already in progress for this bill.", "details": { "kind": "ONLINE", "readerName": null } }
{ "code": "CARD_READER_PAYMENT_UNAVAILABLE", "message": "Card reader payments are not available.", "details": { "reason": "TSE_NOT_ACTIVE" } }

// POST /api/v1/sessions/6650c0ffee0000000000b001/card-reader-payment/cancel   (no body)
// -> 200
{ "status": "open" }

// POST /api/v1/sessions/6650c0ffee0000000000b001/card-reader-payment/retry
{ "expectedTotalCents": 4250 }
// -> 200 the CardReaderPayment with status "IN_PROGRESS", failure null, new startedAt and expiresAt (same id)
```

What happens next arrives over the socket (see Realtime below):

- **Card goes through:** Stripe's webhook captures the authorization while the bill is still frozen for this attempt and records the Payment (`method: 'CARD_READER'`), then `bill.paid`. The bill is never unfrozen in between; receipt and TSE signing are the same as for cash.
- **Card declined, or the reader fails:** `bill.paymentFailed`, then `bill.unfrozen` with reason `FAILED`. The attempt stays on the bill as `FAILED` until Retry, a new start, cancel, a payment, or close. Retry uses the same reader; while the bill was open in between, guests may have ordered, so `expectedTotalCents` may now answer `BILL_CHANGED`.
- **Nobody presents a card before `expiresAt`:** the reader is cleared, then `bill.unfrozen` with reason `EXPIRED`.
- **Cancel:** the reader is cleared and any authorization released, then `bill.unfrozen` with reason `CANCELLED`. Staff always win a cancel: if Stripe cannot be reached the bill unfreezes anyway, and a card that still goes through is released, never charged.
- **Staff record cash or card terminal, or close the table** while the bill is frozen for a card reader: staff win, as for online payments. The reader is cleared and any authorization released, `bill.unfrozen` with reason `STAFF_PAYMENT`, then `bill.paid` (or `session.closed`). If the card already went through, cash answers 409 `BILL_PAID` and close goes ahead. A close that would fail with `BILL_UNPAID` fails before touching the reader.

While the bill is frozen for a card reader: orders and ticket cancels fail with 409 `BILL_FROZEN`, `canPayOnline` is false (starting online answers `ONLINE_PAYMENT_UNAVAILABLE`), and `POST /sessions/:id/online-payment/cancel` answers 200 `{ status: 'paying' }` without touching it. `POST /sessions/:id/payments` still takes only `CASH` and `CARD_TERMINAL`; `CARD_READER` there is 400 `VALIDATION`.

### Test cards (test mode, Simulated Reader only)

```
POST /sessions/:id/card-reader-payment/test-card  { card: TestCard }
  -> 200 CardReaderPayment               still IN_PROGRESS; the outcome follows as events
  -> 409 SIMULATED_READER_LIVE_MODE      the server is in live mode
  -> 409 CARD_READER_NOT_SIMULATED       the attempt is on a real reader
  -> 404                                 no IN_PROGRESS attempt on this bill
  -> 502 PAYMENT_PROVIDER_ERROR
```

| `TestCard` | Stripe test card | Outcome |
|---|---|---|
| `APPROVED` | 4242 4242 4242 4242 (Visa, credit, contactless) | `bill.paid` |
| `DECLINED` | 4000 0000 0000 0002 | `bill.paymentFailed` `DECLINED` |
| `INSUFFICIENT_FUNDS` | 4000 0000 0000 9995 | `bill.paymentFailed` `INSUFFICIENT_FUNDS` |
| `LOST_CARD` | 4000 0000 0000 9987 | `bill.paymentFailed` `LOST_OR_STOLEN_CARD` |
| `STOLEN_CARD` | 4000 0000 0000 9979 | `bill.paymentFailed` `LOST_OR_STOLEN_CARD` |
| `EXPIRED_CARD` | 4000 0000 0000 0069 | `bill.paymentFailed` `EXPIRED_CARD` |
| `PROCESSING_ERROR` | 4000 0000 0000 0119 | `bill.paymentFailed` `PROCESSING_ERROR` |

```jsonc
// POST /api/v1/sessions/6650c0ffee0000000000b001/card-reader-payment/test-card
{ "card": "INSUFFICIENT_FUNDS" }
// -> 200 the CardReaderPayment (IN_PROGRESS); then bill.paymentFailed and bill.unfrozen

// 409
{ "code": "CARD_READER_NOT_SIMULATED", "message": "Test cards work only on a simulated reader." }
```

The staff app shows these buttons only when `cardReaderPayment.reader.simulated` is true.

### Payment and receipt

```ts
Payment (existing)  + paymentDetails: CardPresentDetails | null   // CARD_READER only; null for every other method

CardPresentDetails = {
  type: 'card_present',
  brand,                    // Stripe's brand: visa | mastercard | amex | jcb | diners | discover | unionpay | unknown | ...
  last4,
  funding,                  // credit | debit | prepaid | unknown
  authorizationCode?,       // when the network gave one
  aid?,                     // EMV Application ID, e.g. "A0000000031010"
  applicationLabel?,        // e.g. "VISA CREDIT"
  readMethod,               // contactless_emv | contact_emv | contactless_magstripe_mode | magnetic_stripe_fallback | magnetic_stripe_track2
  transactionId,            // the Stripe PaymentIntent id
  authorizedAt,
}
```

`Receipt.paymentDetails` (existing, ONLINE) is also set for `CARD_READER`, with the `CardPresentDetails` above, kept when the payment was recorded. The receipt shows the method `CARD_READER` with the same label as `CARD_TERMINAL`: **"Card"** ("Karte" in German copy), followed by the card details. Guests are not told whether the card was taken on a Card Reader or a Card Terminal.

```jsonc
// Payment with method CARD_READER
{
  "id": "6650c0ffee0000000000d001",
  "sessionId": "6650c0ffee0000000000b001",
  "method": "CARD_READER",
  "amountCents": 4250,
  "paidAt": "2026-11-22T19:01:12.000Z",
  "receiptToken": "9f1c2b7e4a6d8e0f1a2b3c4d5e6f7a8b",
  "signature": { "status": "PENDING" },
  "paymentDetails": {
    "type": "card_present",
    "brand": "visa",
    "last4": "4242",
    "funding": "credit",
    "authorizationCode": "123456",
    "aid": "A0000000031010",
    "applicationLabel": "VISA CREDIT",
    "readMethod": "contactless_emv",
    "transactionId": "pi_3QaBcDeFgHiJkLmN0aBcDeFg",
    "authorizedAt": "2026-11-22T19:01:09.000Z"
  }
}
```

### Sales by payment method (owner, admin; like the other statistics)

```
GET /statistics/sales/payment-methods?start_date&end_date   both or neither; by paidAt
  -> 200 PaymentMethodSales[]          always CASH, CARD, ONLINE, in that order
  -> 400 { error }                     only one of start_date, end_date, or an invalid date

PaymentMethodSales = {
  group: 'CASH' | 'CARD' | 'ONLINE',   // CARD = CARD_TERMINAL + CARD_READER
  count, totalCents,
  methods: [{ method: PaymentMethod, count, totalCents }],   // the exact methods used in the group; [] when none
}
```

```jsonc
// GET /api/v1/statistics/sales/payment-methods
[
  { "group": "CASH", "count": 1, "totalCents": 1000, "methods": [{ "method": "CASH", "count": 1, "totalCents": 1000 }] },
  { "group": "CARD", "count": 3, "totalCents": 7000, "methods": [
    { "method": "CARD_TERMINAL", "count": 2, "totalCents": 3000 },
    { "method": "CARD_READER", "count": 1, "totalCents": 4000 }
  ] },
  { "group": "ONLINE", "count": 0, "totalCents": 0, "methods": [] }
]
```

### Errors

| Code | Status | When |
|---|---|---|
| — | 403 | a role that may not call the route (Card Readers: bar, kitchen, guest; paying: guest). Body `{ message: 'Forbidden' }`, the shared role check |
| `STRIPE_NOT_CONFIGURED` | 503 | the server has no Stripe keys |
| `PAYOUT_ACCOUNT_NOT_READY` | 409 | adding a reader before the Payout Account can take charges (`chargesEnabled: false`) |
| `RESTAURANT_DETAILS_MISSING` | 422 | adding the first reader before the legal address is filled in |
| `CARD_READER_CODE_INVALID` | 422 | the registration code is wrong, expired, already used, or the reader is registered to another Stripe account |
| `SIMULATED_READER_LIVE_MODE` | 409 | adding a Simulated Reader, or presenting a test card, while the server runs with live Stripe keys |
| `CARD_READER_NOT_SIMULATED` | 409 | presenting a test card on a real reader |
| `BILL_PAID` | 409 | starting or retrying on a paid bill; cancelling after the card went through |
| `BILL_CHANGED` | 409 | `expectedTotalCents` is not the bill's total; `details.totalCents` is |
| `BILL_EMPTY` | 422 | starting or retrying when the total is 0 |
| `PAYMENT_IN_PROGRESS` | 409 | starting while the bill is frozen for an online payment, or for a card reader payment on another reader; `details.kind`, `details.readerName` |
| `CARD_READER_BUSY` | 409 | the reader is taking another bill's payment (`details` has that bill's `tableNumber`, `kind`, `pickupNumber` and `guestName`; all four are `null` when the reader is busy with something outside Plate Vista), or removing a reader while it takes one |
| `CARD_READER_OFFLINE` | 409 | starting or retrying on a reader Stripe reports offline |
| `CARD_READER_PAYMENT_UNAVAILABLE` | 409 | starting or retrying while the Payout Account cannot take charges or the TSE is not active; `details.reason` |
| `PAYMENT_PROVIDER_ERROR` | 502 | Stripe failed when adding or removing a reader, starting or retrying (the bill stays open), or presenting a test card |
| `BILL_FROZEN` (existing) | 409 | order or ticket cancel while the bill is frozen, now also for a card reader payment |

### Realtime (PROTOCOL v2.7)

```ts
bill.frozen         { sessionId, expiresAt, kind: 'ONLINE' | 'CARD_READER', readerName: string | null, totalCents }   // staff room + session room
bill.unfrozen       { sessionId, reason: 'CANCELLED' | 'EXPIRED' | 'STAFF_PAYMENT' | 'FAILED' }                    // staff room + session room
bill.paid           { sessionId, paymentId, receiptToken, method: 'CARD_READER', totalCents }                    // staff room + session room (existing event)
bill.paymentFailed  { sessionId, tableNumber: number | null, kind: 'table' | 'pickup', pickupNumber: number | null, guestName: string | null, readerName, amountCents, reason: PaymentFailureReason, message, failedAt }  // staff room only
```

- `bill.frozen` and `bill.unfrozen` gain fields for online payments too: `kind: 'ONLINE'` with `readerName: null`; the guest going back or staff cancelling is `CANCELLED`, the Checkout Session expiring is `EXPIRED`, staff recording a payment or closing the table is `STAFF_PAYMENT`, a delayed online payment failing is `FAILED`. Clients on v2.5/2.6 ignore the new fields.
- `bill.paymentFailed` goes to the staff room only, so the decline reason never shows on the guests' table devices; it is always followed by `bill.unfrozen` with reason `FAILED`, which goes to both.
- Table devices (session room) learn that the bill is being paid on a card reader from `bill.frozen` (`kind`, `readerName`, `totalCents`), and that it is over from `bill.unfrozen` or `bill.paid`.

```jsonc
{ "type": "event", "event": "bill.frozen", "data": { "sessionId": "6650c0ffee0000000000b001", "expiresAt": "2026-11-22T19:05:00.000Z", "kind": "CARD_READER", "readerName": "Bar", "totalCents": 4250 } }
{ "type": "event", "event": "bill.frozen", "data": { "sessionId": "6650c0ffee0000000000b001", "expiresAt": "2026-11-22T19:30:00.000Z", "kind": "ONLINE", "readerName": null, "totalCents": 4250 } }
{ "type": "event", "event": "bill.paymentFailed", "data": { "sessionId": "6650c0ffee0000000000b001", "tableNumber": 4, "readerName": "Bar", "amountCents": 4250, "reason": "INSUFFICIENT_FUNDS", "message": "The card was declined for insufficient funds.", "failedAt": "2026-11-22T19:01:30.000Z" } }
{ "type": "event", "event": "bill.unfrozen", "data": { "sessionId": "6650c0ffee0000000000b001", "reason": "FAILED" } }
{ "type": "event", "event": "bill.paid", "data": { "sessionId": "6650c0ffee0000000000b001", "paymentId": "6650c0ffee0000000000d001", "receiptToken": "9f1c2b7e4a6d8e0f1a2b3c4d5e6f7a8b", "method": "CARD_READER", "totalCents": 4250 } }
```

`src/realtime/PROTOCOL.md` gets its 2.7 changelog entry with the implementation, not before.

### Changing this contract

The React issues for card reader payments mock the API from this section. Any later change to it is made in this document first, in its own commit, and announced with a comment on each affected React issue in `RopeJuve/plate-vista-react` saying what changed; the API and React then follow.
