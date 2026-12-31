import { createGunzip } from "node:zlib";
import type { Files } from "../index.ts";
import { MAX_FILE_BYTES } from "./files.ts";

/** A GitHub repository, optionally at a ref and inside a folder. */
export interface GithubSource {
  owner: string;
  repo: string;
  /** A branch, tag or commit; the default branch when absent. */
  ref?: string;
  /** A folder inside the repository, without slashes at either end. */
  subdir?: string;
}

const SEGMENT = /^[\w.-]+$/u;

/**
 * Reads `https://github.com/<owner>/<repo>` with an optional `/tree/<ref>[/<subdir>]`.
 * A ref that contains a slash cannot be told from a folder, so its first segment is the ref.
 */
export const parseGithubUrl = (input: string): GithubSource => {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`Not a URL: ${input}`);
  }
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") {
    throw new Error(`Only github.com URLs are supported, not ${url.hostname}`);
  }
  const [owner, rawRepo, tree, ref, ...subdir] = url.pathname.split("/").filter(Boolean);
  const repo = rawRepo?.replace(/\.git$/u, "");
  const valid =
    owner &&
    repo &&
    SEGMENT.test(owner) &&
    SEGMENT.test(repo) &&
    (tree === undefined || (tree === "tree" && ref));
  if (!valid) {
    throw new Error(
      `Not a GitHub repository URL: ${input}\nExpected https://github.com/<owner>/<repo>[/tree/<ref>[/<folder>]]`,
    );
  }
  return {
    owner,
    repo,
    ...(ref ? { ref: decodeURIComponent(ref) } : {}),
    ...(subdir.length ? { subdir: subdir.map(decodeURIComponent).join("/") } : {}),
  };
};

/** The URL of what a GitHub URL points at, without its query, fragment or credentials. */
export const githubUrl = (input: string): string => {
  const { owner, repo, ref, subdir } = parseGithubUrl(input);
  const tree = ref
    ? `/tree/${[ref, ...(subdir?.split("/") ?? [])].map(encodeURIComponent).join("/")}`
    : "";
  return `https://github.com/${owner}/${repo}${tree}`;
};

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const EMPTY_BYTES = new Uint8Array(0);
const INLINE_META_CAP = 65_536;

const field = (block: Uint8Array, start: number, length: number) => {
  if (length === 0 || block[start] === 0) return "";
  const bytes = block.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end));
};

const isZeroBlock = (block: Uint8Array) => {
  for (let i = 0; i < 512; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
};

// Sizes are octal text, or base-256 when the high bit of the first byte is set.
const sizeOf = (block: Uint8Array) => {
  if ((block[124]! & 0x80) !== 0) {
    let size = 0;
    for (let i = 125; i < 136; i++) size = size * 256 + block[i]!;
    return size;
  }
  let size = 0;
  for (let i = 124; i < 136; i++) {
    const byte = block[i]!;
    if (byte === 0) break;
    if (byte >= 0x30 && byte <= 0x37) size = size * 8 + (byte - 0x30);
  }
  return size;
};

// A pax record is `<length> <key>=<value>\n`; the length counts the whole record in bytes.
const paxPath = (data: Uint8Array) => {
  let offset = 0;
  let path: string | undefined;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(decoder.decode(data.subarray(offset, space)), 10);
    if (!(length > 0)) break;
    const end = Math.min(data.length, offset + length) - 1;
    if (end > space) {
      const record = decoder.decode(data.subarray(space + 1, end));
      if (record.startsWith("path=")) path = record.slice(5);
    }
    offset += length;
  }
  return path;
};

const hasSkippedSegment = (path: string) => {
  let start = 0;
  while (start <= path.length) {
    const end = path.indexOf("/", start);
    const len = (end === -1 ? path.length : end) - start;
    if (
      (len === 4 && path.startsWith(".git", start)) ||
      (len === 12 && path.startsWith("node_modules", start))
    ) {
      return true;
    }
    if (end === -1) break;
    start = end + 1;
  }
  return false;
};

const matches = (bytes: Uint8Array, start: number, text: string) => {
  for (let i = 0; i < text.length; i++) {
    if (bytes[start + i] !== text.charCodeAt(i)) return false;
  }
  return true;
};

// Standard tar names occupy at most 100 bytes. Leave non-ASCII names to the
// decoder so that BOMs and malformed UTF-8 have the same treatment as long names.
const asciiNameEnd = (header: Uint8Array) => {
  for (let i = 0; i < 100; i++) {
    if (header[i] === 0) return i;
    if (header[i]! >= 128) return -1;
  }
  return 100;
};

const relativeStart = (header: Uint8Array, end: number, prefix: string) => {
  let start = header.indexOf(0x2f);
  start = start < 0 || start >= end ? 0 : start + 1;
  const relative = start + prefix.length;
  if (relative > end || !matches(header, start, prefix)) return -1;
  for (let i = start; i <= end; i++) {
    if (i !== end && header[i] !== 0x2f) continue;
    if (
      (i - start === 4 && matches(header, start, ".git")) ||
      (i - start === 12 && matches(header, start, "node_modules"))
    )
      return -1;
    start = i + 1;
  }
  return relative;
};

// Keep the UTF-8 bytes and offsets, not a string per file skipped by the archive filter.
class PathIndex {
  private bytes = new Uint8Array(4096);
  private offsets = new Uint32Array(256);
  private pos = 0;
  private sorted = false;
  size = 0;

  private reserve(length: number): void {
    const required = this.pos + length + 1;
    if (required > this.bytes.length) {
      const bytes = new Uint8Array(Math.max(required, this.bytes.length * 2));
      bytes.set(this.bytes);
      this.bytes = bytes;
    }
    if (this.size === this.offsets.length) {
      const offsets = new Uint32Array(this.size * 2);
      offsets.set(this.offsets);
      this.offsets = offsets;
    }
    this.sorted = false;
    this.offsets[this.size++] = this.pos;
  }

  addBytes(header: Uint8Array, start: number, end: number): void {
    this.reserve(end - start);
    this.bytes.set(header.subarray(start, end), this.pos);
    this.pos += end - start;
    this.bytes[this.pos++] = 0;
  }

  add(path: string): void {
    this.reserve(path.length * 3);
    this.pos += encoder.encodeInto(path, this.bytes.subarray(this.pos)).written;
    this.bytes[this.pos++] = 0;
  }

  private sort(): void {
    const { bytes, offsets, size } = this;
    const compare = (a: number, b: number) => {
      while (bytes[a] === bytes[b] && bytes[a] !== 0) {
        a++;
        b++;
      }
      return bytes[a]! - bytes[b]!;
    };
    for (let i = 1; i < size; i++) {
      if (compare(offsets[i - 1]!, offsets[i]!) > 0) {
        this.radixSort();
        break;
      }
    }
    this.sorted = true;
  }

  // Partition offsets by the next byte. Only the equal partition advances a
  // byte. Use an explicit stack because long names can share an arbitrary prefix.
  private radixSort(): void {
    const { bytes, offsets } = this;
    const pending = [0, this.size, 0];
    while (pending.length) {
      let depth = pending.pop()!;
      let hi = pending.pop()!;
      let lo = pending.pop()!;
      while (hi - lo > 1) {
        const pivot = bytes[offsets[(lo + hi) >>> 1]! + depth]!;
        let lt = lo;
        let gt = hi;
        for (let i = lo; i < gt;) {
          const offset = offsets[i]!;
          const byte = bytes[offset + depth]!;
          if (byte < pivot) {
            offsets[i++] = offsets[lt]!;
            offsets[lt++] = offset;
          } else if (byte > pivot) {
            offsets[i] = offsets[--gt]!;
            offsets[gt] = offset;
          } else i++;
        }
        if (lt - lo > 1) pending.push(lo, lt, depth);
        if (hi - gt > 1) pending.push(gt, hi, depth);
        if (pivot === 0) break;
        lo = lt;
        hi = gt;
        depth++;
      }
    }
  }

  has(path: string): boolean {
    if (this.size === 0 || path.includes("\0")) return false;
    if (!this.sorted) this.sort();
    const needle = encoder.encode(path);
    const { bytes, offsets, size } = this;
    let low = 0;
    // A name like a/b-c sorts between the exact file a/b and children under a/b/.
    for (const end of [0, 0x2f]) {
      let high = size;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const start = offsets[mid]!;
        let i = 0;
        while (i < needle.length && bytes[start + i] === needle[i]) i++;
        const diff = bytes[start + i]! - (needle[i] ?? end);
        if (diff === 0) return true;
        if (diff < 0) low = mid + 1;
        else high = mid;
      }
    }
    return false;
  }
}

const concatChunks = (chunks: readonly Uint8Array[], total: number): Uint8Array => {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const headerPath = (header: Uint8Array) => {
  const prefix = field(header, 345, 155);
  const name = field(header, 0, 100);
  return prefix ? `${prefix}/${name}` : name;
};

/**
 * The regular files in an uncompressed tar archive (ustar, pax or GNU long names), as path to bytes.
 * Directories, links and pax global headers are skipped.
 */
export const readTar = (archive: Uint8Array): Map<string, Uint8Array> => {
  const files = new Map<string, Uint8Array>();
  let offset = 0;
  let longPath: string | undefined;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (isZeroBlock(header)) break;
    const size = sizeOf(header);
    const type = String.fromCharCode(header[156]!);
    const data = archive.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (type === "x") longPath = paxPath(data) ?? longPath;
    else if (type === "L") longPath = field(data, 0, data.length);
    else if (type !== "g") {
      const path = longPath ?? headerPath(header);
      longPath = undefined;
      if (type === "0" || type === "\0" || type === "7") files.set(path, data);
    }
  }
  return files;
};

type TarMode = "header" | "body" | "meta-chunks" | "skip" | "done";
type BodyKind = "file" | "pax" | "gnu";

interface TarFilterOptions {
  prefix: string;
  maxBytes: number;
  maxArchiveBytes: number;
  keep?: (path: string) => boolean;
}

const createTarSink = ({ prefix, maxBytes, maxArchiveBytes, keep }: TarFilterOptions) => {
  const files = new Map<string, Uint8Array | string>();
  const present = new PathIndex();
  const headerBuf = new Uint8Array(512);
  let headerPos = 0;
  let mode: TarMode = "header";
  let longPath: string | undefined;
  let folderEnded = false;

  let bodyKind: BodyKind = "file";
  let bodyBuf: Uint8Array | undefined;
  let bodyPos = 0;
  let metaKind: "pax" | "gnu" = "pax";
  let metaChunks: Uint8Array[] = [];
  let metaRemaining = 0;
  let metaTotal = 0;
  let currentKey = "";
  let currentPadding = 0;
  let skipRemaining = 0;

  const afterBody = (padding: number) => {
    if (padding > 0) {
      skipRemaining = padding;
      mode = "skip";
    } else {
      mode = "header";
    }
  };

  // `git archive` writes a folder's files together, so the first entry outside a folder that has
  // started means nothing else in the archive belongs to it.
  const skipOutside = (path: string, bytes: number) => {
    if (present.size > 0 && !path.slice(path.indexOf("/") + 1).startsWith(prefix)) {
      folderEnded = true;
      mode = "done";
    } else afterBody(bytes);
  };

  const applyMeta = (kind: "pax" | "gnu", data: Uint8Array) => {
    if (kind === "pax") longPath = paxPath(data) ?? longPath;
    else longPath = field(data, 0, data.length);
  };

  const handleHeader = (header: Uint8Array, chunk: Uint8Array, pos: number): number => {
    if (isZeroBlock(header)) {
      mode = "done";
      return pos;
    }
    const size = sizeOf(header);
    const type = header[156]!;
    const padding = (512 - (size % 512)) % 512;

    if (type === 0x78 || type === 0x4c) {
      const kind: "pax" | "gnu" = type === 0x78 ? "pax" : "gnu";
      if (size === 0) {
        applyMeta(kind, EMPTY_BYTES);
        afterBody(padding);
        return pos;
      }
      if (chunk.byteLength - pos >= size) {
        applyMeta(kind, chunk.subarray(pos, pos + size));
        afterBody(padding);
        return pos + size;
      }
      bodyKind = kind;
      currentPadding = padding;
      if (size <= INLINE_META_CAP) {
        bodyBuf = new Uint8Array(size);
        bodyPos = 0;
        mode = "body";
      } else {
        metaKind = kind;
        metaChunks = [];
        metaRemaining = size;
        metaTotal = size;
        mode = "meta-chunks";
      }
      return pos;
    }

    if (type === 0x67) {
      afterBody(size + padding);
      return pos;
    }

    const extended = longPath;
    longPath = undefined;
    if (type !== 0x30 && type !== 0x00 && type !== 0x37) {
      skipOutside(extended ?? headerPath(header), size + padding);
      return pos;
    }

    // codeload puts everything under one `<repo>-<sha>/` folder.
    let relative: string;
    const end = extended === undefined && header[345] === 0 ? asciiNameEnd(header) : -1;
    if (end !== -1) {
      const start = relativeStart(header, end, prefix);
      if (start === -1) {
        skipOutside(decoder.decode(header.subarray(0, end)), size + padding);
        return pos;
      }
      present.addBytes(header, start, end);
      relative = decoder.decode(header.subarray(start, end));
    } else {
      const path = extended ?? headerPath(header);
      const inRepo = path.slice(path.indexOf("/") + 1);
      if (!inRepo.startsWith(prefix) || hasSkippedSegment(inRepo)) {
        skipOutside(path, size + padding);
        return pos;
      }
      relative = inRepo.slice(prefix.length);
      present.add(relative);
    }
    const keepFile = size <= maxBytes && size <= maxArchiveBytes && (!keep || keep(relative));
    if (!keepFile) {
      if (files.size > 0) files.delete(relative);
      afterBody(size + padding);
      return pos;
    }

    if (size === 0) {
      files.set(relative, EMPTY_BYTES);
      afterBody(padding);
      return pos;
    }

    const buf = new Uint8Array(size);
    if (chunk.byteLength - pos >= size) {
      buf.set(chunk.subarray(pos, pos + size));
      files.set(relative, buf);
      afterBody(padding);
      return pos + size;
    }
    bodyKind = "file";
    bodyBuf = buf;
    bodyPos = 0;
    currentKey = relative;
    currentPadding = padding;
    mode = "body";
    return pos;
  };

  /** Returns true once the requested folder is complete and the rest of the archive is not needed. */
  const push = (chunk: Uint8Array): boolean => {
    let pos = 0;
    const len = chunk.byteLength;
    while (pos < len && mode !== "done") {
      if (mode === "header") {
        if (headerPos === 0 && len - pos >= 512) {
          const header = chunk.subarray(pos, pos + 512);
          pos = handleHeader(header, chunk, pos + 512);
        } else {
          const take = Math.min(512 - headerPos, len - pos);
          headerBuf.set(chunk.subarray(pos, pos + take), headerPos);
          headerPos += take;
          pos += take;
          if (headerPos === 512) {
            headerPos = 0;
            pos = handleHeader(headerBuf, chunk, pos);
          }
        }
      } else if (mode === "skip") {
        const take = Math.min(skipRemaining, len - pos);
        skipRemaining -= take;
        pos += take;
        if (skipRemaining === 0) mode = "header";
      } else if (mode === "body") {
        const buf = bodyBuf!;
        const take = Math.min(buf.byteLength - bodyPos, len - pos);
        buf.set(chunk.subarray(pos, pos + take), bodyPos);
        bodyPos += take;
        pos += take;
        if (bodyPos === buf.byteLength) {
          if (bodyKind === "file") files.set(currentKey, buf);
          else applyMeta(bodyKind, buf);
          bodyBuf = undefined;
          currentKey = "";
          afterBody(currentPadding);
        }
      } else {
        const take = Math.min(metaRemaining, len - pos);
        metaChunks.push(chunk.slice(pos, pos + take));
        metaRemaining -= take;
        pos += take;
        if (metaRemaining === 0) {
          applyMeta(metaKind, concatChunks(metaChunks, metaTotal));
          metaChunks = [];
          afterBody(currentPadding);
        }
      }
    }
    return folderEnded;
  };

  const finish = () => {
    if (mode === "body" && bodyKind === "file" && bodyBuf) {
      files.set(currentKey, bodyBuf.subarray(0, bodyPos));
      bodyBuf = undefined;
    }
  };

  return { files, present, push, finish };
};

/** Options for githubFiles; fetch is replaceable so tests need no network. */
export interface GithubFilesOptions {
  fetch?: typeof fetch;
  /** The largest file kept; a larger one is left out. */
  maxBytes?: number;
  /** Limits the announced size and the compressed and unpacked bytes read until the folder ends. Unlimited by default. */
  maxArchiveBytes?: number;
  /** Aborts the download and decompression. */
  signal?: AbortSignal;
  /** Whether a file's contents are kept in memory; skipped files stay visible to `exists`. */
  keep?: (path: string) => boolean;
}

/** A tarball larger than `maxArchiveBytes`, gzipped or unpacked. */
export class ArchiveTooLargeError extends Error {
  readonly source: string;
  readonly limit: number;

  constructor(source: string, limit: number) {
    super(`${source} is larger than ${limit} bytes`);
    this.name = "ArchiveTooLargeError";
    this.source = source;
    this.limit = limit;
  }
}

/** A requested subfolder that is absent from the tarball. */
export class ArchiveFolderNotFoundError extends Error {
  readonly source: string;
  readonly folder: string;

  constructor(source: string, folder: string) {
    super(`${source} has no folder ${folder}`);
    this.name = "ArchiveFolderNotFoundError";
    this.source = source;
    this.folder = folder;
  }
}

// Streams compressed chunks through gunzip into `onChunk`, stopping as soon as either compressed
// or uncompressed bytes pass `limit`, `signal` aborts or `onChunk` returns true.
const streamGunzip = async (
  response: Response,
  limit: number,
  source: string,
  signal: AbortSignal | undefined,
  onChunk: (chunk: Uint8Array) => boolean,
): Promise<void> => {
  signal?.throwIfAborted();
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new ArchiveTooLargeError(source, limit);
  }

  let compressed = 0;
  let uncompressed = 0;
  const gunzip = createGunzip({ chunkSize: 65_536 });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let failed: unknown;
  let stopped = false;
  const hasFailed = () => failed !== undefined;
  const isOver = () => stopped || hasFailed();

  const fail = (error: unknown) => {
    if (failed !== undefined) return;
    failed = error;
    gunzip.destroy(error instanceof Error ? error : new Error(String(error)));
    if (reader) void reader.cancel().catch(() => {});
  };

  const onAbort = () => fail(signal!.reason ?? new DOMException("Aborted", "AbortError"));
  signal?.addEventListener("abort", onAbort, { once: true });

  const done = new Promise<void>((resolve, reject) => {
    gunzip.on("data", (chunk: Uint8Array) => {
      if (isOver()) return;
      uncompressed += chunk.byteLength;
      if (uncompressed > limit) {
        fail(new ArchiveTooLargeError(source, limit));
        return;
      }
      try {
        if (!onChunk(chunk)) return;
        stopped = true;
        resolve();
        gunzip.destroy();
        if (reader) void reader.cancel().catch(() => {});
      } catch (error) {
        fail(error);
      }
    });
    gunzip.once("end", () => {
      if (hasFailed()) reject(failed);
      else resolve();
    });
    gunzip.once("error", (error) => {
      fail(error);
      reject(failed);
    });
    gunzip.once("close", () => {
      if (hasFailed()) reject(failed);
    });
  });

  // Prevent unhandled rejection if the producer fails before `await done`.
  done.catch(() => {});

  try {
    if (!response.body) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      signal?.throwIfAborted();
      if (bytes.byteLength > limit) throw new ArchiveTooLargeError(source, limit);
      gunzip.end(bytes);
    } else {
      reader = response.body.getReader();
      for (;;) {
        if (isOver()) break;
        const { done: eof, value } = await reader.read();
        if (eof || isOver()) break;
        compressed += value.byteLength;
        if (compressed > limit) {
          fail(new ArchiveTooLargeError(source, limit));
          break;
        }
        // A later read can fail before zlib emits the folder boundary in this chunk.
        await new Promise<void>((resolve) => {
          const finish = () => {
            gunzip.off("close", finish);
            gunzip.off("error", finish);
            resolve();
          };
          gunzip.once("close", finish);
          gunzip.once("error", finish);
          gunzip.write(value, finish);
        });
      }
      if (!isOver()) gunzip.end();
    }
    await done;
  } catch (error) {
    fail(error);
    throw failed;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (hasFailed() && reader) {
      await reader.cancel().catch(() => {});
    }
    reader?.releaseLock();
  }
};

/**
 * A GitHub repository (or one folder of it) as Files named `owner/repo`, from codeload's tarball.
 * Throws on a URL that is not a GitHub repository, on a repository or ref GitHub does not serve,
 * and with ArchiveTooLargeError when the announced size or bytes read exceed `maxArchiveBytes`.
 */
export const githubFiles = async (
  url: string,
  {
    fetch: get = fetch,
    maxBytes = MAX_FILE_BYTES,
    maxArchiveBytes = Number.POSITIVE_INFINITY,
    signal,
    keep,
  }: GithubFilesOptions = {},
): Promise<Files> => {
  signal?.throwIfAborted();
  const { owner, repo, ref, subdir } = parseGithubUrl(url);
  const name = `${owner}/${repo}`;
  const at = ref ?? "HEAD";
  const response = await get(
    `https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(at)}`,
    signal ? { signal } : undefined,
  );
  if (response.status === 404) {
    await response.body?.cancel();
    throw new Error(
      ref
        ? `GitHub has no ref ${ref} in ${name}, or the repository is private or missing`
        : `GitHub repository ${name} not found, or it is private`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`GitHub answered ${response.status} for ${name}@${at}`);
  }
  const source = `${name}@${at}`;
  const prefix = subdir ? `${subdir}/` : "";
  const tar = createTarSink({ prefix, maxBytes, maxArchiveBytes, keep });
  await streamGunzip(response, maxArchiveBytes, source, signal, tar.push);
  tar.finish();

  if (subdir && tar.present.size === 0) {
    throw new ArchiveFolderNotFoundError(source, subdir);
  }
  return {
    name,
    paths: [...tar.files.keys()].sort(),
    text: async (path) => {
      const entry = tar.files.get(path);
      if (entry === undefined || typeof entry === "string") return entry;
      const text = decoder.decode(entry);
      tar.files.set(path, text);
      return text;
    },
    exists: async (path) => path === "." || tar.present.has(path),
  };
};
