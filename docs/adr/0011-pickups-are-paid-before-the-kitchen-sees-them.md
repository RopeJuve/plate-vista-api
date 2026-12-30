# Pickups are paid before the kitchen sees them

At a table, guests order first and pay at the end. A Pickup (ADR-0010), online or at the counter, is the other way round: its Order is saved as **held** and reaches the stations only when its Payment is recorded. A Pickup's guest has no table to be found at, and someone ordering online can simply not turn up, so food made before the money arrives is food the restaurant may throw away.

Recording the Payment releases the Order in the same transaction, whatever the payment method: the Pickup Number is assigned, the items count as sold, and the Order and the Payment are queued for signing (ADR-0003, ADR-0005). Staff hear about it after the commit.

## Considered Options

- **Send the Order at once and mark it unpaid.** Staff would have to judge which orders to trust, and every unpaid one would already be signed, counted and in need of a cancellation.
- **Keep an online cart somewhere else and create the Order when the payment arrives.** Nothing to hide until then, but the webhook would have to price and create the Order after the guest has paid, when an item may have sold out or changed its price. It would also need a second record of what is being paid for; the Bill already is one.
- **Pay online later, at the counter.** Out of scope: it brings back orders nobody collects.

## Consequences

- Whatever reads Orders as placed ones must leave held ones out. A held counter Order is shown to staff as waiting for payment; a held online Order is not shown to them at all.
- Staff and guests at a table change Orders only through the WebSocket. Over HTTP an Order is placed by starting an online Pickup and discarded by cancelling one; paying a Pickup releases its Order, and a Refund (ADR-0012) takes items off it. An online guest has no token yet, so placing a Pickup is one public HTTP request: it prices the items, saves the held Order and freezes its Bill in one transaction, then asks Stripe for the Checkout Session.
- A crash after that transaction leaves a frozen Bill that no one was sent to Stripe for. The same client-generated order id picks it up again, so the guest never has two.
- The `Bestellung` is signed after the payment rather than before it. To be confirmed with a tax adviser before real sales.
