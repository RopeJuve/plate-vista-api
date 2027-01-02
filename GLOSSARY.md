# Plate Vista

Restaurant ordering: guests order from their table by QR code, staff work the orders at the bar and in the kitchen, and the owner runs the restaurant from the dashboard.

## Language

### Restaurant and people

**Restaurant**:
One business using Plate Vista, identified to guests and staff by its slug. Everything else belongs to exactly one restaurant.
_Avoid_: Tenant (in product language), shop, venue

**Restaurant Profile**:
What guests see about a restaurant: its logo, its address, and its weekly opening hours. Separate from the legal details a receipt needs; a profile without an address of its own shows the legal address.
_Avoid_: About page, branding, public details

**Opening Hours**:
The times in a restaurant's own timezone, per weekday, when it is open; a day has up to three ranges, and a range that closes before it opens runs past midnight. Outside them guests cannot order for themselves, online or at a table; staff can still enter orders, and pickups already started are not affected. A restaurant with none set is never closed.
_Avoid_: Business hours, service times

**Restaurant Type**:
What kind of business a restaurant is: a Restaurant, or an Imbiss (a counter such as pizza by the slice). The owner chooses it at registration, where it decides which ways of ordering start switched on: tables for a Restaurant, pickup for an Imbiss. After that the two switches alone decide what is possible; changing the type later never changes them.
_Avoid_: Business type, category, plan

**Owner**:
The person who registered the restaurant and manages it from the dashboard; signs in with their email.
_Avoid_: Admin (an admin is a staff role below the owner)

**Staff**:
Anyone working in a restaurant other than its owner (admin, bar, kitchen), signing in with the restaurant's slug and their username.
_Avoid_: Employee (in product language), user

### Menu

**Menu Item**:
Something a guest can order, with a price, an optional description, and an optional image.
_Avoid_: Product, dish (a menu item may be a drink)

**Category**:
A named section of a restaurant's menu, with its own station and VAT rate, shown to guests in the restaurant's chosen order; every menu item is in exactly one. Its name is unique within the restaurant, ignoring case.
_Avoid_: Menu section, type

**Default Categories**:
The standard set of categories every restaurant starts with, which the owner may rename, reorder, or delete.

**Station**:
Where a menu item is prepared and its orders are worked: the bar or the kitchen. It belongs to the item's category, never to the item itself.
_Avoid_: Department, area

**Menu Import**:
Adding many menu items at once from one or more menu sources, run by the owner or an admin. It produces an import draft, and nothing reaches the menu until they confirm it. A menu listing one item at several sizes becomes one menu item per size. A restaurant can start at most 5 menu imports in 24 hours; one whose menu reader found no menu items does not count. A draft whose reading found no items, could not reach the menu reader (no API key or spending limit reached), or failed otherwise is failed with that reason; it stays visible until the next menu import replaces it.
_Avoid_: Product import, bulk upload, menu scan

**Import Draft**:
The menu items a menu import found, waiting for review: each can be corrected, moved to another category, or left out. Items whose title is already on the menu, ignoring case and surrounding whitespace, are skipped unless the reviewer chooses to update their price and description, and an item whose title matches an archived menu item restores it with the imported details; each item is suggested an existing category whose name or meaning fits its menu heading, and a heading that fits none becomes a proposed new category, whose station and VAT rate the reviewer confirms. An item cannot be confirmed without a price. A restaurant has at most one open import draft, shared by the owner and admins, discarded if not confirmed within 7 days; confirming adds all its chosen items and new categories together or none of them, and cannot be undone as a whole.
_Avoid_: Preview, staging menu

**Menu Source**:
A file the restaurant already has that lists its menu (a photo of the menu, a PDF, or a spreadsheet), uploaded for a menu import.
_Avoid_: Menu file, attachment

**Placeholder Image**:
What guests and staff see for a menu item that has no image of its own: a glass for bar items, a plate for kitchen items.

### Ordering

**Order**:
What a guest asks for in one go, at a table or without one: one or more menu items with quantities, placed by the guest or by staff for them. It appears once on the bill, however many stations prepare it, and it is only as far along as its slowest ticket.
_Avoid_: Ticket (a ticket is one station's part of an order), round

**Pickup**:
A bill with no table, for exactly one order that the guest collects at the counter; more food means a new pickup. Staff enter it at the counter, or the guest places it online, where a name is required. It is paid before anything is prepared: until then its order is held. Staff can change or discard a held counter order; a held online order is not shown to staff at all. An online pickup is abandoned, and closes unpaid, when the guest cancels, the time to pay runs out or the payment fails; staff never see it, and trying again is a new pickup. Paying releases the order to the stations, and once every ticket that is not cancelled is served (handed over), or everything is refunded, the pickup closes by itself. It exists only while the restaurant has pickup switched on; pickups already placed continue when it is switched off. Online pickups can also be paused, which stops guests from starting new ones and leaves the counter as it is. The guest of an online pickup follows it through a private link, which only shows that pickup; until the pickup is paid, whoever holds the link can also pay for it or cancel it, and nothing else. The guest's name is deleted 30 days after the pickup closes (one that never closes: 30 days after it was opened); its number stays.
_Avoid_: Takeaway, collection, delivery, counter table

**Pickup Number**:
The short number a guest is called by when their pickup is ready. A pickup gets it when it is paid. Numbers start at 1 for each restaurant and business day, which begins at 04:00 in the restaurant's timezone; some may be skipped. Wherever a table's number says which bill something belongs to, a pickup shows this number; its receipt shows it next to the receipt number.
_Avoid_: Order number, receipt number (the TSE's number for a payment), queue number

**Ticket**:
The part of an order that one station works, with its own progress. An order has one ticket for each station it has items for, so drinks can be served while the food is still cooking.
_Avoid_: Order, sub-order

### Paying

**Bill**:
Everything a table orders during one visit, from its first order until staff close the table, or everything in one order collected at the counter, which has no table. Its total leaves out cancelled tickets. Guests pay for the whole bill, not for each order, and once paid it takes no more orders or cancellations; only a pickup's bill can still be refunded. While a payment is in progress (a guest paying online, or a card reader waiting for the card) the bill is frozen: it takes no orders or cancellations until that payment completes, fails, or is cancelled or abandoned. A bill has at most one payment in progress.
_Avoid_: Check, tab, order (an order is one round on the bill)

**Payment**:
Settling a bill, in cash, by card on a card reader or at a card terminal, or online. Staff record cash and card terminal payments; the payment provider records card reader and online payments; the guest's device never does. It never changes once recorded; money given back is a refund.
_Avoid_: Checkout (the page an online payment is made on), transaction (a transaction is the till's record)

**Checkout**:
The page where a guest pays a bill online. It shows what is being paid for; the payment provider takes the payment details on it. Opening it freezes the bill, and going back from it unpaid cancels the payment; closing it any other way leaves the payment in progress until its time runs out, and at a table anyone can continue it.
_Avoid_: Payment page, Stripe page, payment (the settling itself)

**Refund**:
Money given back on a payment, for all or some items of a paid pickup, recorded by the owner or an admin with a reason. It is a record of its own with its own TSE signature and receipt; the payment and its receipt stay as they were. Its amount comes from what was paid, never typed in. A payment can have several, until nothing is left to refund. Refunded items no longer count as sold, and those not handed over yet are not made. Cash and card terminal refunds are recorded after staff gave the money back; the payment provider sends card reader and online ones back to the card. A refund takes effect only once the money is on its way: until then it is pending, or it failed and can be retried. One that fails after it took effect stays in effect, since the guest is still owed the money. A table's bill has none.
_Avoid_: Late payment (never became a payment, and goes back by itself), cancellation, storno (in English copy), chargeback

**Card Reader**:
A Stripe card reader registered to the restaurant, which staff send a bill's payment to from Plate Vista; the amount always comes from the bill, never typed on the reader. If the bill is settled some other way before the card goes through, the guest's card is released and never charged. The owner or an admin adds and removes card readers.
_Avoid_: Terminal (a card terminal is one Plate Vista does not talk to), POS device

**Simulated Reader**:
A card reader that exists only while Plate Vista runs against Stripe's test mode, for trying card reader payments without hardware.
_Avoid_: Test reader, fake reader

**Card Terminal**:
Any card machine at the restaurant that Plate Vista does not talk to; staff take the card on it and record the payment by hand.
_Avoid_: Card reader, EC-Gerät (in English copy)

**Late Payment**:
An online payment that completes after its bill was already paid, was no longer frozen, or was closed; it is sent back in full automatically and is never a Payment, so sending it back is not a Refund.
_Avoid_: Double payment, overpayment, refund

**Payout Account**:
The restaurant's own account at Stripe, which guests' online and card reader payments are paid into. The owner sets it up from the dashboard on a Stripe-hosted page, and only the owner may manage it.
_Avoid_: Connect account, Stripe account (in product language)

**Receipt**:
The guest's record of a payment: what was bought, VAT per rate, total, payment method, and the TSE signature. Guests open it by link or QR code, without signing in. A refund has a receipt of its own and leaves the payment's unchanged.
_Avoid_: Invoice, Beleg (in English copy), bill

**Receipt Number**:
The number that identifies a receipt: the TSE's transaction number for its payment, so it exists only once the payment is signed.
_Avoid_: Bill number, invoice number

**Service Period**:
The time a receipt covers: from the bill's first order that was not wholly cancelled to its payment.
_Avoid_: Visit duration, Leistungszeitraum (in English copy)

**Hospitality Section**:
The part of a receipt a business guest fills in by hand to deduct a meal as entertainment: who was hosted, the occasion, place and date, and a signature.
_Avoid_: Bewirtungsbeleg (in English copy), expense form

**TSE**:
The certified signing device German law requires for a till, rented from fiskaly; every order and every payment is signed by the restaurant's TSE.
_Avoid_: Fiscal printer, Kasse

**VAT Rate**:
The tax rate a menu item is sold at, taken from its category: 19 % (normal) or 7 % (reduced, e.g. food eaten in).
_Avoid_: Tax class, MwSt (in English copy)

### Demo data

**Sample Menu**:
Realistic demo menu items with photos, added to a restaurant for development and demos only.
_Avoid_: Seed data (in product language), test menu
