// What the menu reader sends Claude for each kind of Menu Source: Claude reads
// images and PDFs, but not HEIC or spreadsheets, so those are converted first.
import test from "node:test";
import assert from "node:assert/strict";
import { readMenu, setMenuReaderClient, setMenuSourceFetch } from "../../src/modules/menuImports/menuReader.js";
import { createFakeClaude } from "../support/fakeClaude.js";
import { xlsx } from "../support/xlsx.js";

const CLOUD = "https://res.cloudinary.com/demo";
const FOLDER = "plate-vista/abc/imports";
const categories = [{ id: "507f1f77bcf86cd799439011", name: "Drinks" }];

let claude;
let fetched;
// Serves `files` by URL, as Cloudinary delivers them.
const serve = (files) =>
  setMenuSourceFetch(async (url) => {
    fetched.push(url);
    const body = files[url];
    if (!body) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, arrayBuffer: async () => Uint8Array.from(body).buffer };
  });

// The content blocks of the request, without the closing instructions.
const sourceBlocks = () => claude.calls[0].messages[0].content.slice(0, -1);

test.beforeEach(() => {
  claude = createFakeClaude();
  setMenuReaderClient(claude);
  fetched = [];
  serve({});
});

test.after(() => {
  setMenuReaderClient(null);
  setMenuSourceFetch(null);
});

test("a PDF is sent as a document Claude fetches", async () => {
  const url = `${CLOUD}/image/upload/v1712/${FOLDER}/karte.pdf`;
  await readMenu({ sources: [{ url, name: "karte.pdf" }], categories });
  assert.deepEqual(sourceBlocks(), [{ type: "document", source: { type: "url", url } }]);
});

test("a HEIC photo is sent as Cloudinary's JPEG rendition of it", async () => {
  const url = `${CLOUD}/image/upload/v1712/${FOLDER}/IMG_0001.heic`;
  await readMenu({ sources: [{ url, name: "IMG_0001.HEIC", bytes: 3_000_000 }], categories });
  assert.deepEqual(sourceBlocks(), [
    {
      type: "image",
      source: { type: "url", url: `${CLOUD}/image/upload/c_limit,h_2576,w_2576,q_auto/v1712/${FOLDER}/IMG_0001.jpg` },
    },
  ]);
});

test("a photo larger than Claude takes is sent as a JPEG rendition; a smaller one as it is", async () => {
  const large = `${CLOUD}/image/upload/v1712/${FOLDER}/large.png`;
  const small = `${CLOUD}/image/upload/v1712/${FOLDER}/small.webp`;
  await readMenu({
    sources: [
      { url: large, name: "large.png", bytes: 8 * 1024 * 1024 },
      { url: small, name: "small.webp", bytes: 400_000 },
    ],
    categories,
  });
  assert.deepEqual(sourceBlocks(), [
    {
      type: "image",
      source: { type: "url", url: `${CLOUD}/image/upload/c_limit,h_2576,w_2576,q_auto/v1712/${FOLDER}/large.jpg` },
    },
    { type: "image", source: { type: "url", url: small } },
  ]);
});

test("a spreadsheet is sent as text with every sheet and its name", async () => {
  const url = `${CLOUD}/raw/upload/v1712/${FOLDER}/karte.xlsx`;
  serve({
    [url]: xlsx([
      { name: "Getränke", rows: [["Getränk", "Preis"], ["Cola 0,3 l", 3.5], [], [null, "nur Mittags"]] },
      { name: "Speisen", rows: [["Schnitzel", "mit Pommes", 14.5]] },
    ]),
  });
  await readMenu({ sources: [{ url, name: "Karte.xlsx" }], categories });
  assert.deepEqual(fetched, [url]);
  assert.deepEqual(sourceBlocks(), [
    {
      type: "text",
      text:
        'Spreadsheet "Karte.xlsx", sheet "Getränke":\nGetränk\tPreis\nCola 0,3 l\t3.5\n\tnur Mittags\n\n' +
        'Spreadsheet "Karte.xlsx", sheet "Speisen":\nSchnitzel\tmit Pommes\t14.5',
    },
  ]);
});

test("a CSV is sent as its text, also when it is not UTF-8", async () => {
  const utf8 = `${CLOUD}/raw/upload/v1712/${FOLDER}/a.csv`;
  const windows1252 = `${CLOUD}/raw/upload/v1712/${FOLDER}/b.csv`;
  serve({
    [utf8]: Buffer.from("﻿Titel;Preis\nGemüsesuppe;4,50\n", "utf8"),
    [windows1252]: Buffer.from("Titel;Preis\nGemüsesuppe;4,50\n", "latin1"),
  });
  await readMenu({ sources: [{ url: utf8, name: "a.csv" }, { url: windows1252, name: "b.csv" }], categories });
  assert.deepEqual(sourceBlocks(), [
    { type: "text", text: 'Spreadsheet "a.csv":\nTitel;Preis\nGemüsesuppe;4,50' },
    { type: "text", text: 'Spreadsheet "b.csv":\nTitel;Preis\nGemüsesuppe;4,50' },
  ]);
});

test("a spreadsheet that cannot be downloaded or read fails the read", async () => {
  const missing = `${CLOUD}/raw/upload/v1712/${FOLDER}/missing.xlsx`;
  const broken = `${CLOUD}/raw/upload/v1712/${FOLDER}/broken.xlsx`;
  serve({ [broken]: Buffer.from("not a zip") });
  for (const url of [missing, broken]) {
    await assert.rejects(readMenu({ sources: [{ url, name: "x.xlsx" }], categories }), { name: "MenuReaderError" });
  }
  assert.equal(claude.calls.length, 0, "nothing is sent to Claude");
});
