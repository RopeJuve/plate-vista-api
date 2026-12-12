import { createHash } from "node:crypto";
import { AppError } from "./errors.js";

// Browsers upload images straight to Cloudinary; the API only signs the
// upload, so files never pass through (or count against) our request limits
// and the API secret never leaves the server.
// https://cloudinary.com/documentation/authentication_signatures

const credentials = () => {
  const {
    CLOUDINARY_CLOUD_NAME: cloudName,
    CLOUDINARY_API_KEY: apiKey,
    CLOUDINARY_API_SECRET: apiSecret,
  } = process.env;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new AppError("INTERNAL", "Image uploads are not configured", 503);
  }
  return { cloudName, apiKey, apiSecret };
};

// Cloudinary signs the request's parameters sorted by name, joined as a query
// string, with the API secret appended.
const sign = (params, apiSecret) =>
  createHash("sha1")
    .update(
      Object.keys(params)
        .sort()
        .map((key) => `${key}=${params[key]}`)
        .join("&") + apiSecret
    )
    .digest("hex");

// One folder per restaurant, so its images can be found and cleaned up later.
const menuFolder = (restaurantId) => `plate-vista/${restaurantId}/menu`;
export const logoFolder = (restaurantId) => `plate-vista/${restaurantId}/logo`;
// Menu Sources for a Menu Import; deleted once their Import Draft is done (ADR-0009).
export const importsFolder = (restaurantId) => `plate-vista/${restaurantId}/imports`;

export const LOGO_FORMATS = ["jpg", "png", "webp"];
// Cloudinary cannot enforce a size in a signed upload; the browser checks it.
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;

export const signMenuImageUpload = (restaurantId, now = Date.now()) => {
  const { cloudName, apiKey, apiSecret } = credentials();
  const folder = menuFolder(restaurantId);
  const timestamp = Math.floor(now / 1000);
  return { cloudName, apiKey, folder, timestamp, signature: sign({ folder, timestamp }, apiSecret) };
};

// No SVG: an SVG can carry script.
export const signLogoUpload = (restaurantId, now = Date.now()) => {
  const { cloudName, apiKey, apiSecret } = credentials();
  const folder = logoFolder(restaurantId);
  const timestamp = Math.floor(now / 1000);
  const allowedFormats = LOGO_FORMATS.join(",");
  const signature = sign({ allowed_formats: allowedFormats, folder, timestamp }, apiSecret);
  return { cloudName, apiKey, folder, timestamp, allowedFormats, maxBytes: LOGO_MAX_BYTES, signature };
};

// Photos (HEIC is what iPhones take), PDFs and spreadsheets. Cloudinary
// stores a PDF or HEIC as an image and a spreadsheet as a raw file.
export const MENU_SOURCE_FORMATS = ["jpg", "png", "webp", "heic", "pdf", "xlsx", "csv"];
// The browser checks it before uploading; an import refuses a larger source.
export const MENU_SOURCE_MAX_BYTES = 10 * 1024 * 1024;

export const signMenuSourceUpload = (restaurantId, now = Date.now()) => {
  const { cloudName, apiKey, apiSecret } = credentials();
  const folder = importsFolder(restaurantId);
  const timestamp = Math.floor(now / 1000);
  const allowedFormats = MENU_SOURCE_FORMATS.join(",");
  const signature = sign({ allowed_formats: allowedFormats, folder, timestamp }, apiSecret);
  return { cloudName, apiKey, folder, timestamp, allowedFormats, maxBytes: MENU_SOURCE_MAX_BYTES, signature };
};

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// True when `url` is a file Cloudinary delivers from `folder` of our cloud,
// as one of `resourceTypes` in one of `formats`: what the browser uploaded
// with our signature.
export const isUploadIn = (url, { folder, formats, resourceTypes = ["image"] }) => {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  if (typeof url !== "string" || !cloudName) return false;
  const extensions = formats.includes("jpg") ? [...formats, "jpeg"] : formats;
  return new RegExp(
    `^https://res\\.cloudinary\\.com/${escapeRegExp(cloudName)}/(?:${resourceTypes.join("|")})/upload/(?:v\\d+/)?` +
      `${escapeRegExp(folder)}/[^/?#]+\\.(?:${extensions.join("|")})$`,
    "i"
  ).test(url);
};

// .../image/upload/v1712/plate-vista/abc/logo/x1.webp -> plate-vista/abc/logo/x1
export const publicIdFromUrl = (url) => {
  const match = /^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/(?:v\d+\/)?(.+)\.[a-z0-9]+$/i.exec(
    String(url || "")
  );
  return match ? match[1] : null;
};

// The URL of a JPEG rendition of an uploaded image, scaled down to fit
// `maxSide` pixels: .../image/upload/v1712/x/menu.heic ->
// .../image/upload/c_limit,h_2576,w_2576,q_auto/v1712/x/menu.jpg
export const jpegRendition = (url, { maxSide }) => {
  const match = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.+)\.[a-z0-9]+$/i.exec(String(url || ""));
  if (!match) return null;
  return `${match[1]}c_limit,h_${maxSide},w_${maxSide},q_auto/${match[2]}.jpg`;
};

// .../raw/upload/v1712/plate-vista/abc/imports/menu.pdf -> raw, plate-vista/abc/imports/menu.pdf
// A raw (non-image) upload's public id keeps its extension; an image's does not.
const uploadFromUrl = (url) => {
  const match = /^https:\/\/res\.cloudinary\.com\/[^/]+\/(image|raw)\/upload\/(?:v\d+\/)?([^?#]+)$/i.exec(String(url || ""));
  if (!match) return null;
  const [, resourceType, path] = match;
  if (resourceType === "raw") return { resourceType, publicId: path };
  const publicId = publicIdFromUrl(url);
  return publicId ? { resourceType, publicId } : null;
};

const destroy = async ({ resourceType, publicId }, { fetch: doFetch = globalThis.fetch, now = Date.now() } = {}) => {
  const { cloudName, apiKey, apiSecret } = credentials();
  const timestamp = Math.floor(now / 1000);
  const body = new URLSearchParams({
    public_id: publicId,
    timestamp: String(timestamp),
    api_key: apiKey,
    signature: sign({ public_id: publicId, timestamp }, apiSecret),
  });
  const res = await doFetch(`https://api.cloudinary.com/v1_1/${cloudName}/${resourceType}/destroy`, {
    method: "POST",
    body,
  });
  if (!res.ok) throw new Error(`Cloudinary destroy failed with ${res.status}`);
  return true;
};

// Deletes one uploaded image. Resolves to false when there is nothing to do.
export const destroyImage = async (url, options) => {
  const publicId = publicIdFromUrl(url);
  return publicId ? destroy({ resourceType: "image", publicId }, options) : false;
};

// Deletes one upload, an image or a raw file (a PDF or a spreadsheet).
// Resolves to false when there is nothing to do.
export const destroyUpload = async (url, options) => {
  const upload = uploadFromUrl(url);
  return upload ? destroy(upload, options) : false;
};
