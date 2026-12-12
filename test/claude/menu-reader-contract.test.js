// Contract test: runs the menu reader's real request (src/modules/menuImports/menuReader.js)
// against the Claude API, so a parameter the live API refuses fails here, not
// in an owner's import. test/support/fakeClaude.js only knows what we told it.
//
// Runs only with ANTHROPIC_API_KEY set; skips otherwise. `npm run test:claude`
// reads it from .env. Each run costs a few cents.
import { test } from "node:test";
import assert from "node:assert/strict";
import { crc32, deflateSync } from "node:zlib";
import { menuReaderModel, readMenu } from "../../src/modules/menuImports/menuReader.js";

const skip = process.env.ANTHROPIC_API_KEY ? false : "needs ANTHROPIC_API_KEY";

const chunk = (type, data) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};

// A blank white 32 x 32 PNG: no menu on it.
const tinyPng = () => {
  const size = 32;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, 0xff)]);
  const pixels = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

test(`the menu reader's request is accepted by ${menuReaderModel()} and answers the extraction schema`, { skip, timeout: 300000 }, async () => {
  const items = await readMenu({
    sources: [{ url: `data:image/png;base64,${tinyPng().toString("base64")}` }],
    categories: [{ id: "507f1f77bcf86cd799439011", name: "Drinks" }],
  });
  assert.ok(Array.isArray(items));
  for (const item of items) {
    assert.equal(typeof item.title, "string");
    assert.ok(item.priceCents === null || Number.isInteger(item.priceCents));
  }
});

test(`the menu reader's request with a spreadsheet is accepted by ${menuReaderModel()} and reads its rows`, { skip, timeout: 300000 }, async () => {
  const csv = "Titel;Beschreibung;Preis\nPils 0,5 l;;4,20\nSchnitzel;mit Pommes;14,50\n";
  const items = await readMenu({
    sources: [{ url: `data:text/csv;base64,${Buffer.from(csv).toString("base64")}`, name: "karte.csv" }],
    categories: [{ id: "507f1f77bcf86cd799439011", name: "Drinks" }],
  });
  assert.deepEqual(
    items.map((item) => [item.title, item.priceCents]).sort(),
    [["Pils 0,5 l", 420], ["Schnitzel", 1450]]
  );
});
