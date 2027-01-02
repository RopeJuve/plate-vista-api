# Third-party APIs: Stripe, fiskaly and Claude

Stripe, fiskaly and the Claude API change their APIs faster than an agent's training data, so a call written from memory can be one the live API refuses. Our test doubles (`test/support/fakeStripe.js`, `test/support/fakeFiskaly.js`, `test/support/fakeClaude.js`) were written from the same memory as the code, so green tests prove nothing about the API itself.

## Before adding or changing a call

1. Find the API version we actually run (below), not the one you remember.
2. Read that version's API reference for every parameter you send and every field you read, plus the changelog since it, at `docs.stripe.com/changelog`, fiskaly's SIGN DE v2 docs, or the Claude API docs at `platform.claude.com/docs`.
3. Change the test double to behave as the live API does, including refusing what it refuses, before you change the code.
4. Stripe: run `npm run test:stripe` and see it pass. Claude: run `npm run test:claude` and see it pass.

## Stripe

- The only file that calls Stripe is `src/modules/payouts/stripe.js`. Add new calls there.
- **API version:** the `stripe` package fixes it, and we don't override it. It's in `node_modules/stripe/cjs/apiVersion.js` (`2026-10-28.endive` as of stripe 23.1). Upgrading the package changes the API version, so read the changelog for every version in between.
- **Known break:** this API version refuses `payment_method_types` on PaymentIntents, SetupIntents and Checkout Sessions. Terminal PaymentIntents use `allowed_payment_method_types: ["card_present"]`.
- **Contract test:** `test/stripe/stripe-contract.test.js` runs our real calls against Stripe test mode, with a Simulated Reader for Terminal. It runs through `npm run test:stripe`, which reads `.env`, and skips without a test-mode `STRIPE_SECRET_KEY` and `STRIPE_TEST_ACCOUNT_ID`. CI runs it with the `STRIPE_TEST_SECRET_KEY` and `STRIPE_TEST_ACCOUNT_ID` repo secrets. Give every new call in `stripe.js` a case there.
- **The in-app Checkout** (#171, [ADR-0013](adr/0013-guests-pay-on-our-own-checkout-with-stripes-fields.md)) is a Checkout Session with `ui_mode: "elements"`. Built from Stripe's API reference and the SDK's types (read 2027-01-02); the contract test has a case for it, not yet run against Stripe.
  - It takes one `return_url`, where Stripe sends the guest back after they authenticate *or cancel* on a payment method's own page. `success_url` and `cancel_url` are refused. So are `branding_settings`, `custom_text`, `custom_fields`, `submit_type`, `after_expiration`, `optional_items` and `origin_context`.
  - Its `url` is null. The browser needs its `client_secret`, the connected account's id and our publishable key (`STRIPE_PUBLISHABLE_KEY`). Keep the client secret out of logs, addresses and events: whoever has it can pay.
  - We send `adaptive_pricing: { enabled: false }`, as its default is the restaurant's Dashboard setting and guests pay in euros.
  - A repeated idempotency key with other parameters is refused, so a hosted and an in-app request have different keys.
  - Stripe requires the guest's email to confirm. Stripe's own fields collect it; we don't send one.
- **Refunds** (#162): made with `payment_intent`, `amount` and `metadata` on the connected account. Stripe refuses `refund_application_fee: true` for a charge without a platform fee ("Attempting to refund_application_fee on ch_…, but it has no application fee"; seen in user reports, not in the reference), so we read the PaymentIntent's `application_fee_amount` first, for a Refund and for a Late Payment. A refund that `succeeded` can still become `failed`, and only `refund.failed` tells us: without that event enabled on the live destination, money that came back goes unnoticed. Use `refund.*`, not `charge.refunded` (it carries the Charge) or `charge.refund.updated` (some methods only). Events for refunds we did not make (a Late Payment's, or one from the owner's own Stripe Dashboard) arrive too and are ignored.
- **A failed delayed payment** (#152): a Checkout Session stays `complete` + `unpaid` both while a bank debit is processed and after it failed. Its PaymentIntent tells them apart: `requires_payment_method` or `canceled` after a failure (SDK 23.1, `PaymentIntents.d.ts`: a failed payment "transitions to the requires_payment_method status or the canceled status"; `Checkout/Sessions.d.ts`: the PaymentIntent of a Checkout Session can't be confirmed by us). `hasOnlinePaymentFailed` in `stripe.js` reads it, because `checkout.session.async_payment_failed` may never arrive. Not yet seen with a real failing debit in test mode.
- **Webhooks:** two event destinations, set up by hand in the Dashboard once per mode, each with its own signing secret:

  | Route | Payload | Events | Secret |
  |---|---|---|---|
  | `POST /api/v1/webhooks/stripe` | **snapshot**, API version as above | `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `payment_intent.amount_capturable_updated`, `payment_intent.payment_failed`, `terminal.reader.action_failed`, `refund.updated`, `refund.failed`, from connected accounts | `STRIPE_WEBHOOK_SECRET` |
  | `POST /api/v1/webhooks/stripe/accounts` | **thin** | `v2.core.account[requirements].updated`, `v2.core.account[configuration.merchant].capability_status_updated` | `STRIPE_ACCOUNT_WEBHOOK_SECRET` |

  A destination with the other payload style is answered 400 `STRIPE_WEBHOOK_WRONG_PAYLOAD`; a new event type goes in the table, the destination, and `HANDLERS` in `payout.service.js`. `test/stripe/stripe-webhook-sdk.test.js` checks our parsing against the real SDK offline.

## fiskaly

- The only file that calls fiskaly is `src/modules/tse/fiskaly.client.js`, using KassenSichV SIGN DE **v2** (`FISKALY_BASE_URL`, default `https://kassensichv-middleware.fiskaly.com/api/v2`).
- There is no contract test against fiskaly's test environment yet, so a change here needs the docs check above done by hand.

## Claude

- The only file that calls Claude is `src/modules/menuImports/menuReader.js` (the menu reader of a Menu Import, ADR-0009), through the official `@anthropic-ai/sdk`. Tests swap its client with `setMenuReaderClient` for `test/support/fakeClaude.js`.
- **Model:** `MENU_READER_MODEL`, default `claude-opus-5-5`. Another model can accept different parameters: run the contract test with it before switching.
- **Key:** `ANTHROPIC_API_KEY`, a pay-as-you-go key with a monthly spending limit (ADR-0009). Without it starting an import answers 503 `MENU_IMPORT_UNAVAILABLE`.
- **Unavailable:** the reader fails a draft with reason `unavailable` when the key is missing, or the API answers 401 (`authentication_error`), 402 (`billing_error`), 403 (`permission_error`), or an error whose `error.details.error_code` (the SDK's `errorCode`) is a spend limit: `enforced_spend_limit_reached` (the usage tier's monthly cap, a 429), `contract_spend_limit_reached`, `linked_organization_spend_limit_reached` or `organization_on_hold`. A spend limit set by hand on the organization or workspace answers 400 `invalid_request_error` with no error code; only its message tells it apart, and the docs say not to match messages, so it fails the draft with the generic reason `error`. Every other API error is `error` too. Codes as listed under `ErrorDetails` at `platform.claude.com/docs/en/api/$shared` (checked 2026-12-12).
- **The request:** streamed (`client.beta.messages.stream(...)` then `finalMessage()`), adaptive thinking, `output_config.effort: "medium"` (set explicitly: the default differs per model), structured output (`output_config.format`, a JSON schema of the items), and server-side refusal fallback (beta `server-side-fallback-2026-07-01`, `fallbacks: "default"`). Menu Sources become content blocks in `src/modules/menuImports/sourceBlocks.js`. JPEG, PNG and WebP photos go as image URLs that Claude fetches from Cloudinary. PDFs go as `document` blocks with a URL source. Claude takes neither HEIC nor images over 5 MB, so those go as a Cloudinary JPEG rendition (`c_limit,h_2576,w_2576,q_auto`). Claude does not read spreadsheets, so we download each XLSX or CSV and send it as a text block, one line per row, every sheet under its name (`read-excel-file`). The Cloudinary account must allow PDF delivery (Settings → Security), or Claude cannot fetch the PDFs.
- **Limits:** starting an import refuses more than 10 sources, a source over 10 MB and a PDF over 10 pages (the page count Cloudinary reports on upload) with 400, before anything is read.
- **Known breaks on Claude Opus 5.5:** `thinking: {type: "disabled"}`, `budget_tokens`, `temperature`/`top_p`/`top_k`, assistant prefill and forced `tool_choice` (`any`/`tool`) all return 400. The deprecated top-level `output_format` is replaced by `output_config.format`.
- **Refusals** come back as HTTP 200 with `stop_reason: "refusal"`; check `stop_reason` before reading the content. The reader treats a refusal, `max_tokens`, or a reply that is not the schema as a failed read: the draft becomes `failed`.
- **We never trust the reply:** the menu import service drops items without a title, nulls prices that are not whole non-negative cents and category ids that are not the restaurant's, and folds a proposed new category whose name matches an existing one, ignoring case, into that category.
- **Contract test:** `test/claude/menu-reader-contract.test.js` sends the reader's real request with a tiny blank image, and with a two-row CSV. It runs through `npm run test:claude`, which reads `.env`, and skips without `ANTHROPIC_API_KEY`. Run it by hand after changing the request, the model or the SDK version.
