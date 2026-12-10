# Menu Import reads menus with the Claude API on a pay-as-you-go key

A Menu Import sends every Menu Source (photo, PDF or spreadsheet) to Claude through the Anthropic API, billed per use against an API key with a hard monthly spending limit, and turns the reply into an Import Draft. Menus are too varied in layout (columns, sizes, dotted leaders, merged spreadsheet cells) for OCR and hand-written parsing, and one AI path for every kind of source is less to build than a parser per format. An import costs roughly $0.20 on Claude Opus 5.5; we start there and move to a cheaper model only once it holds up on a test set of real menus.

## Considered Options

- **The developer's Claude subscription (the OAuth token the AFK workflow uses).** Not allowed: Anthropic does not let third-party products run on claude.ai login or rate limits, and restaurants' imports would compete with the developer's own coding for the same usage limits.
- **OCR plus our own parsing rules.** Cheap, but breaks on real menu layouts, leaving the owner to fix most items by hand.
- **A free spreadsheet template parsed without AI.** Deferred to a later version; v1 has only the AI path.

## Consequences

- When the monthly spending limit is reached, Menu Import is unavailable until the next month; there is no non-AI fallback in v1.
- Each restaurant is limited to 5 AI imports per day, so one restaurant cannot use up the shared budget.
- Menu Sources leave Plate Vista for Anthropic; they are deleted from our storage once their Import Draft is confirmed or discarded.
