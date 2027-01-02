# Guests pay on our own Checkout, with Stripe's fields in it

Until now "Pay online" sent the guest to a page hosted by Stripe. We move the Checkout into the guest app, for a table's Bill and for an online Pickup: the page, the items, the total, the button and the messages are ours, and only the payment fields are Stripe's. Being sent to another site to pay felt foreign, and guests should see that they are still paying this restaurant. The page says that Stripe processes the payment and that Plate Vista never sees the card details.

Underneath it stays a Stripe Checkout Session, a direct charge on the restaurant's Payout Account (ADR-0006), created with `ui_mode: "elements"` instead of the hosted page. Freezing, expiry, webhooks, Late Payments and Refunds are all built on the Checkout Session, and keep working as they are.

## Considered Options

- **Stay on Stripe's hosted page, with the restaurant's logo and colours.** The least to maintain, but the guest still leaves for another site.
- **Stripe's whole form embedded in our page.** Less work, but it still looks like Stripe's page with our header around it.
- **Our page on a bare PaymentIntent.** The same look, but expiry and every webhook handler would have to be rebuilt around another Stripe object, for no gain to the guest.
- **Fall back to the hosted page when Stripe's fields don't load.** It means cancelling one payment and starting another, and keeping two Checkouts for good. The guest can try again instead, or at a table pay with the staff.

## Consequences

- **The Payout Account's Stripe id and Stripe's publishable key reach the browser**, which we had ruled out before: Stripe's fields cannot load for a direct charge without them. Neither can move money. Secret keys still never leave the server.
- The guest app's Content-Security-Policy has to allow Stripe's script and frames. The script is loaded only on the Checkout.
- Apple Pay needs the guest app's domain registered on every restaurant's Payout Account. We do that ourselves, for the existing accounts too. Which payment methods are offered stays the restaurant's choice in its own Stripe settings.
- There is no `cancel_url` any more: going back is ours to notice, and cancels the payment as before. Methods such as PayPal still leave the page to confirm, and come back to it.
- While it is open, the Checkout has to follow the Bill: paid, unfrozen or expired elsewhere, it takes the fields away and says what happened. A payment that completes anyway is a Late Payment.
- During the change the API serves both, and the app asks for the one it wants, so that open phones keep working and we can go back. The hosted one is removed once the new one has proven itself.

## Not confirmed

To be checked in Stripe's test mode before building on it; so far we have only read the types of `stripe` 23.1 and `@stripe/stripe-js` 10.5:

- Whether paying requires the guest's email. If so, the Checkout asks for it, or takes it from Apple Pay or Google Pay, and passes it to Stripe without keeping it. We never send a made-up one.
- That the fields, the wallets and a method that redirects work on a connected account with our fee, `expires_at` and expiring the Checkout Session early.
