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

const notConfigured = () => new AppError("INTERNAL", "Menu import is not set up on this server", 503);

const client = () => {
  if (clientOverride) return clientOverride;
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw notConfigured();
  if (!defaultClient || defaultClientKey !== key) {
    defaultClient = new Anthropic({ apiKey: key });
    defaultClientKey = key;
  }
  return defaultClient;
};

// Throws unless the server can reach Claude, so an import is refused up front
// rather than failing in the background.
export const assertMenuReaderConfigured = () => {
  client();
};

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

// sources: [{ url, name, bytes }]; categories: [{ id, name }]. Resolves to the
// items array Claude wrote; throws MenuReaderError when there is none to give,
// and the SDK's errors when the call itself fails.
export const readMenu = async ({ sources, categories }) => {
  const content = await blocksFor(sources);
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
  const message = await stream.finalMessage();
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
