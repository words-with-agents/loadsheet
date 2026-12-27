import { parseReport, shareableReport, type Report } from "@loadsheet/schema/report";

/*
  A shared report rides in the URL: `#/report?r=<deflate-raw, base64url>`.
  It carries counters and names only, never a description, and the fragment never reaches a server.
*/
async function pipe(
  bytes: Uint8Array<ArrayBuffer>,
  stream: CompressionStream | DecompressionStream,
) {
  return new Uint8Array(
    await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer(),
  );
}

const B64_CHUNK = 0x8000;

/** @internal */
export function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    bin += Reflect.apply(String.fromCharCode, null, bytes.subarray(i, i + B64_CHUNK));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** @internal */
export function fromBase64Url(code: string): Uint8Array<ArrayBuffer> {
  const bin = atob(code.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const codes = new WeakMap<Report, Promise<string>>();

export function shareCode(r: Report) {
  const cached = codes.get(r);
  if (cached) return cached;
  const code = compress(r).catch((error) => {
    codes.delete(r);
    throw error;
  });
  codes.set(r, code);
  return code;
}

async function compress(r: Report) {
  const z = await pipe(
    new TextEncoder().encode(JSON.stringify(shareableReport(r))),
    new CompressionStream("deflate-raw"),
  );
  return toBase64Url(z);
}

export async function fromShareCode(code: string) {
  const z = fromBase64Url(code);
  return parseReport(
    JSON.parse(new TextDecoder().decode(await pipe(z, new DecompressionStream("deflate-raw")))),
  );
}
