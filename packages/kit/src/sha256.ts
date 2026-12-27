// SHA-256 over UTF-8 text: WebCrypto by default so `@loadsheet/kit` stays browser-safe, with an
// internal hook registered by `@loadsheet/kit/node` and `@loadsheet/kit/files` for sync `node:crypto`.
const encoder = new TextEncoder();
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

let syncSha256: ((text: string) => string) | undefined;

/** Registers a synchronous SHA-256 implementation (used by Node entries). */
export const setSyncSha256 = (fn: ((text: string) => string) | undefined): void => {
  syncSha256 = fn;
};

const webCryptoSha256 = async (text: string): Promise<string> => {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) hex += HEX[bytes[i]!]!;
  return hex;
};

/** The sha256 of a text's UTF-8 bytes, as lowercase hex. */
export const sha256 = (text: string): Promise<string> =>
  syncSha256 ? Promise.resolve(syncSha256(text)) : webCryptoSha256(text);
