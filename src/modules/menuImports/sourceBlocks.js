// Turns the Menu Sources of a Menu Import into the content blocks the menu
// reader sends Claude. Claude reads JPEG, PNG and WebP images and PDFs, but
// neither HEIC nor spreadsheets: a HEIC photo goes as Cloudinary's JPEG
// rendition, a spreadsheet as text with every sheet.
import readXlsxFile from "read-excel-file/node";
import { jpegRendition, MENU_SOURCE_MAX_BYTES } from "../../shared/cloudinary.js";

// The largest image Claude takes; a larger photo goes as a rendition.
const CLAUDE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
// Claude scales a longer side down to about this anyway.
const RENDITION_MAX_SIDE = 2576;

let fetchOverride = null;

// For tests: replace (or with null, restore) the fetch that downloads
// spreadsheets from Cloudinary.
export const setMenuSourceFetch = (fn) => {
  fetchOverride = fn || null;
};

// Why a Menu Source could not be turned into something Claude reads.
export class MenuSourceError extends Error {
  constructor(message) {
    super(message);
    this.name = "MenuSourceError";
  }
}

// A data: URL (the contract test's tiny files) is sent inline.
const dataUrl = (url) => {
  const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,(.+)$/i.exec(url);
  return match ? { mediaType: match[1].toLowerCase(), data: match[2] } : null;
};

const FORMAT_OF_MEDIA_TYPE = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "text/csv": "csv",
};

const formatOf = (url) => {
  const inline = dataUrl(url);
  if (inline) return FORMAT_OF_MEDIA_TYPE[inline.mediaType] ?? null;
  const extension = /\.([a-z0-9]+)$/i.exec(url)?.[1]?.toLowerCase();
  return extension === "jpeg" ? "jpg" : extension;
};

const download = async (url) => {
  const inline = dataUrl(url);
  if (inline) return Buffer.from(inline.data, "base64");
  let res;
  try {
    res = await (fetchOverride ?? globalThis.fetch)(url);
  } catch (error) {
    throw new MenuSourceError(`A menu source was not downloaded: ${error?.message ?? error}`);
  }
  if (!res.ok) throw new MenuSourceError(`A menu source was not downloaded (${res.status})`);
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > MENU_SOURCE_MAX_BYTES) throw new MenuSourceError("A menu source is larger than an import takes");
  return body;
};

// Spreadsheets exported on Windows are often not UTF-8.
const decodeText = (bytes) => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
};

const cellText = (value) => {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).replace(/\s+/g, " ").trim();
};

// One line per row, cells separated by tabs; empty rows left out.
const sheetText = (rows) =>
  rows
    .map((row) => row.map(cellText))
    .map((cells) => {
      while (cells.length && cells.at(-1) === "") cells.pop();
      return cells.join("\t");
    })
    .filter(Boolean)
    .join("\n");

const quoted = (name) => JSON.stringify(String(name ?? "spreadsheet"));

const spreadsheetBlock = async (source, format) => {
  const bytes = await download(source.url);
  if (format === "csv") {
    return { type: "text", text: `Spreadsheet ${quoted(source.name)}:\n${decodeText(bytes).trim()}` };
  }
  let sheets;
  try {
    sheets = await readXlsxFile(bytes);
  } catch (error) {
    throw new MenuSourceError(`A spreadsheet was not readable: ${error?.message ?? error}`);
  }
  return {
    type: "text",
    text: sheets
      .map(({ sheet, data }) => `Spreadsheet ${quoted(source.name)}, sheet ${quoted(sheet)}:\n${sheetText(data)}`)
      .join("\n\n"),
  };
};

const imageBlock = (source, format) => {
  const inline = dataUrl(source.url);
  if (inline) return { type: "image", source: { type: "base64", media_type: inline.mediaType, data: inline.data } };
  const needsRendition = format === "heic" || source.bytes > CLAUDE_IMAGE_MAX_BYTES;
  const url = needsRendition ? jpegRendition(source.url, { maxSide: RENDITION_MAX_SIDE }) : source.url;
  if (!url) throw new MenuSourceError("A menu photo has no JPEG rendition");
  return { type: "image", source: { type: "url", url } };
};

const documentBlock = (source) => {
  const inline = dataUrl(source.url);
  if (inline) return { type: "document", source: { type: "base64", media_type: "application/pdf", data: inline.data } };
  return { type: "document", source: { type: "url", url: source.url } };
};

const sourceBlock = (source) => {
  const format = formatOf(source.url);
  switch (format) {
    case "jpg":
    case "png":
    case "webp":
    case "heic":
      return imageBlock(source, format);
    case "pdf":
      return documentBlock(source);
    case "xlsx":
    case "csv":
      return spreadsheetBlock(source, format);
    default:
      throw new MenuSourceError(`A menu source has a format Claude cannot read: ${format ?? "unknown"}`);
  }
};

// sources: [{ url, name, bytes }], in order. Throws a MenuSourceError when one
// cannot be turned into a block.
export const sourceBlocks = (sources) => Promise.all(sources.map(sourceBlock));
