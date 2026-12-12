// The only file that talks to Claude (ADR-0009). It reads the Menu Sources of
// a Menu Import and returns the menu items it found, as Claude wrote them:
// the caller validates them. Tests swap the SDK client for
// test/support/fakeClaude.js; nothing in a test reaches Claude.
// Before changing the request, read docs/third-party-apis.md.
import Anthropic from "@anthropic-ai/sdk";
import { AppError } from "../../shared/errors.js";
import { MENU_READER_DEFAULT_MODEL } from "../../config/env.js";
import { sourceBlocks } from "./sourceBlocks.js";

export { setMenuSourceFetch } from "./sourceBlocks.js";

let clientOverride = null;
let defaultClient = null;
let defaultClientKey = null;

// null restores the real client.
export const setMenuReaderClient = (client) => {
  clientOverride = client;
};

// Why a read could not reach Claude at all: no API key, or Claude refused the
// key, its billing or its spending limit (ADR-0009). Menu Import is
// unavailable until someone fixes that; reading again does not help.
export class MenuReaderUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "MenuReaderUnavailableError";
  }
}

const client = () => {
  if (clientOverride) return clientOverride;
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new MenuReaderUnavailableError("ANTHROPIC_API_KEY is not set");
  if (!defaultClient || defaultClientKey !== key) {
    defaultClient = new Anthropic({ apiKey: key });
    defaultClientKey = key;
  }
  return defaultClient;
};

// Throws unless the server can reach Claude, so an import is refused up front
// rather than failing in the background.
export const assertMenuReaderConfigured = () => {
  try {
    client();
  } catch (error) {
    if (error?.name !== "MenuReaderUnavailableError") throw error;
    throw new AppError("MENU_IMPORT_UNAVAILABLE", "Menu import is not available on this server");
  }
};

// API errors that mean the key cannot be used: a bad or revoked key (401), a
// billing problem (402), a key without access (403), or a spending limit
// reached, which the API marks with an error code (docs/third-party-apis.md).
const UNAVAILABLE_STATUSES = new Set([401, 402, 403]);
const SPEND_LIMIT_CODES = new Set([
  "enforced_spend_limit_reached",
  "contract_spend_limit_reached",
  "linked_organization_spend_limit_reached",
  "organization_on_hold",
]);
const isUnavailable = (error) =>
  UNAVAILABLE_STATUSES.has(error?.status) || SPEND_LIMIT_CODES.has(error?.errorCode);

// Why a read gave no items: Claude declined, ran out of room, or answered
// something that is not the extraction schema.
export class MenuReaderError extends Error {
  constructor(message) {
    super(message);
    this.name = "MenuReaderError";
  }
}

const INSTRUCTIONS = `You read a restaurant's menu, given as photos, PDFs or spreadsheets, and list the menu items on it.

Rules:
- Copy only what is printed. Never invent or complete a description or a price. When the menu shows no description, description is null; when it shows no price, priceCents is null.
- priceCents is the price in cents as an integer: "4,50 €" is 450, "12" is 1200.
- When one item is offered in several sizes, list one item per size and put the size in the title, for example "Cola 0,3 l" and "Cola 0,5 l".
- Leave out allergen and additive codes and their markers (such as "A, C, G", superscript numbers or "1,3") from titles and descriptions.
- Headings such as "Drinks" or "Pizza" are categories, not items. Never list a heading as an item.
- For each item, suggest the existing category whose name or meaning fits the heading the item is listed under, including across languages (a "Getränke" heading fits a "Drinks" category). Use its id. When no existing category fits, categoryId is null and proposedCategory names a new category for the heading, in the menu's language, with station "bar" for drinks and "kitchen" for food. When an existing category fits, proposedCategory is null.
- Keep the menu's language. Do not translate titles or descriptions.
- A spreadsheet comes as text, one line per row with cells separated by tabs, under the name of its sheet. Its layout is free: read headings, items, descriptions and prices from where they are.
- When the sources show no menu items, return an empty list.`;

// What Claude must answer (structured outputs).
const EXTRACTION_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          description: { anyOf: [{ type: "string" }, { type: "null" }] },
          priceCents: { anyOf: [{ type: "integer" }, { type: "null" }] },
          categoryId: { anyOf: [{ type: "string" }, { type: "null" }] },
          proposedCategory: {
            anyOf: [
              {
                type: "object",
                properties: {
                  name: { type: "string" },
                  station: { type: "string", enum: ["bar", "kitchen"] },
                },
                required: ["name", "station"],
                additionalProperties: false,
              },
              { type: "null" },
            ],
          },
        },
        required: ["title", "description", "priceCents", "categoryId", "proposedCategory"],
        additionalProperties: false,
      },
    },
  },
  required: ["items"],
  additionalProperties: false,
};

export const menuReaderModel = () => process.env.MENU_READER_MODEL || MENU_READER_DEFAULT_MODEL;

// A source that cannot be sent fails the read like a reply that cannot be used.
const blocksFor = async (sources) => {
  try {
    return await sourceBlocks(sources);
  } catch (error) {
    if (error?.name === "MenuSourceError") throw new MenuReaderError(error.message);
    throw error;
  }
};

const ask = (content, categories) => {
  const stream = client().beta.messages.stream({
    model: menuReaderModel(),
    max_tokens: 64000,
    thinking: { type: "adaptive" },
    output_config: { effort: "medium", format: { type: "json_schema", schema: EXTRACTION_SCHEMA } },
    // A declined request is re-run on the model Anthropic recommends for it.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: INSTRUCTIONS,
    messages: [
      {
        role: "user",
        content: [
          ...content,
          {
            type: "text",
            text: `The restaurant's existing categories:\n${JSON.stringify(categories)}\n\nList the menu items in these menu sources.`,
          },
        ],
      },
    ],
  });
  return stream.finalMessage();
};

const itemsOf = (message) => {
  if (message.stop_reason === "refusal") {
    throw new MenuReaderError(`Claude declined to read the menu (${message.stop_details?.category ?? "no category"})`);
  }
  if (message.stop_reason === "max_tokens") {
    throw new MenuReaderError("Claude ran out of output tokens before finishing the menu");
  }
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  let reply;
  try {
    reply = JSON.parse(text);
  } catch {
    throw new MenuReaderError("Claude's reply was not JSON");
  }
  if (!Array.isArray(reply?.items)) throw new MenuReaderError("Claude's reply had no items list");
  return reply.items;
};

// sources: [{ url, name, bytes }]; categories: [{ id, name }]. Resolves to the
// items array Claude wrote; throws MenuReaderError when there is none to give,
// MenuReaderUnavailableError when Claude cannot be used, and the SDK's other
// errors when the call itself fails.
export const readMenu = async ({ sources, categories }) => {
  const content = await blocksFor(sources);
  let message;
  try {
    message = await ask(content, categories);
  } catch (error) {
    if (isUnavailable(error)) {
      throw new MenuReaderUnavailableError(`Claude cannot be used: ${error.status} ${error.errorCode ?? error.type}`);
    }
    throw error;
  }
  return itemsOf(message);
};
