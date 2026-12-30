import { randomBytes } from "node:crypto";

// A token that is the only proof needed to open a private link: 32 hex digits.
export const newLinkToken = () => randomBytes(16).toString("hex");
