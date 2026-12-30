# A Refund is its own signed record

When a paid Pickup is refunded we write a new record, the **Refund**: which items and quantities, the amount worked out from what was paid, the reason, who, when, a status (`pending`, `done`, `failed`) and its own TSE signature. The Payment, its signature and its Receipt never change. The TSE signs the Refund as two more transactions of the kinds it already knows (ADR-0003): a negative `Kassenbeleg` for the money and a correcting `Bestellung` for the items. We chose this because a signed record can't be altered, only followed by another one, and because the guest may already hold the Receipt.

## Considered Options

- **Changing or deleting the Payment.** One record to read, but it contradicts what the TSE signed and what is printed on the Receipt, and several partial Refunds would have nowhere to go.
- **A negative Payment.** Reuses the model, but a bill has exactly one Payment and that rule is what stops a double payment; every reader of Payments would also have to learn about negative ones.
- **fiskaly's `CANCELLATION` receipt type.** It is for a receipt aborted before it was finished (AVBelegabbruch). fiskaly documents a refund as a new, finished `RECEIPT` transaction with negative values.

## Consequences

- The Payment of a Pickup keeps the lines it paid for, because a Refund takes items off the order and the Receipt must not follow.
- A Refund reserves its items when it is saved, writing the session, so two at the same moment never give the same item back twice. Only one that `failed` without ever taking effect gives them free again.
- A Refund takes effect (tickets, sales, signatures) only when it becomes `done`. Cash and Card Terminal Refunds are `done` at once, because staff gave the money back by hand; one that Stripe has to carry out (ADR-0006) waits as `pending` until Stripe has accepted it.
- Both signatures use the same lock, retries, sweep and failed-signature list as every other one. The Refund stands when signing fails.
- A Refund's `Kassenbeleg` waits until its Payment's is signed, so the TSE never holds a negative receipt without its positive one. Staff see on the Refund what it waits for, and it is signed as soon as the Payment is. A Payment without a `tse` part, from before the TSE, holds nothing up.
- An order refunded before its `Bestellung` was signed is still signed as it was paid, and then corrected, so the TSE's record always shows the sale and its correction.
- The correction covers every refunded item, also ones already handed over, so that the signed orders and the signed money agree.
- A Refund names its Payment. A DSFinV-K export, which we don't have yet, needs that reference to the original transaction; SIGN DE itself has no field for it that we know of.
- Only Pickups are refunded; a paid table's bill still takes no changes.

## When Stripe sends the money back

- `status` says where the money is; whether the Refund took effect (tickets, sales, signatures) is separate, and happens once. A Refund took effect if it has its `tse` part.
- **Stripe can report a failure after it accepted the refund**, when both signatures may exist already. The Refund then becomes `failed` but stays in effect: its items stay refunded, and nothing is signed, unsigned or put back on sale. The restaurant still owes the guest that money, so the signed records are right; only the sending has to be repeated, with a retry that signs nothing again. We rejected a counter-record (a positive `Kassenbeleg` and `Bestellung`, then a new Refund): it would record a sale of food that was never handed over, and three signed records for one refund. We also rejected leaving it `done`, because the guest does not have the money.
- Every attempt has a number. It is part of Stripe's idempotency key and only goes up when a `failed` Refund is retried, so repeating a request whose answer was lost can't send the money twice. Because Stripe forgets keys after a day, we also always look for this Refund at Stripe (`metadata.refundId`) before asking for it. An answer we never got leaves it `pending`, never `failed`.
- A stale answer about an earlier attempt never changes a later one, and a Refund only becomes `done` from `pending`, so no order of answers, webhooks, sweeps and retries makes it take effect twice.
- A card that is gone for good can't be repaid this way. The owner then gives the money back by other means outside Plate Vista; recording that is not built.

## Not confirmed

Before going live, check with fiskaly's test environment (our fake was written from its documentation, not from the API):

- The exact format of a negative amount. fiskaly documents "negative values" and strings with two decimals; we send `"-12.50"` in both amount lists and have not seen that spelling in their documentation.
- A `Bestellung` with a negative quantity (`"-1"`) and a positive price. We already send this for cancelled tickets.

And with a Steuerberater:

- Whether a Refund that stays signed is right when the money came back from the bank and the guest is repaid in cash instead (it was signed as `NON_CASH`).
- Whether giving a whole receipt back counts as a refund or as a cancellation, which decides the storno flag in the DSFinV-K export.
- Whether items that were handed over and refunded for goodwill need the negative `Bestellung` at all.
