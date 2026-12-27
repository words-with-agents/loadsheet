// A zstd stream decoded frame by frame, for `.jsonl.zst` transcripts.
import * as NodeZlib from "node:zlib";

/** Matches `reader.ts`'s read chunk size, avoiding 16 KiB slices on large transcripts. */
const ZSTD_CHUNK_BYTES = 256 * 1024;

/** One zstd decoder and what its events said since. */
interface ZstdDecoder {
  readonly decoder: NodeZlib.ZstdDecompress;
  ended: boolean;
  failure: unknown;
  /** Runs on each of its events. */
  wake: () => void;
}

function openZstdDecoder(onChunk: (chunk: Buffer) => void): ZstdDecoder {
  const decoder = NodeZlib.createZstdDecompress({ chunkSize: ZSTD_CHUNK_BYTES });
  const state: ZstdDecoder = {
    decoder,
    ended: false,
    failure: undefined,
    wake: () => undefined,
  };
  decoder.on("data", (chunk: Buffer) => {
    if (state.failure !== undefined) return;
    try {
      onChunk(chunk);
    } catch (error) {
      state.failure = error;
      state.wake();
    }
  });
  decoder.on("end", () => {
    state.ended = true;
    state.wake();
  });
  decoder.on("error", (error: unknown) => {
    state.failure ??= error;
    state.wake();
  });
  return state;
}

async function waitUntil(current: ZstdDecoder, reached: () => boolean): Promise<void> {
  while (!reached()) {
    if (current.failure !== undefined) throw current.failure;
    await new Promise<void>((resolve) => {
      current.wake = resolve;
    });
  }
  if (current.failure !== undefined) throw current.failure;
}

const ZSTD_MAGIC = 0xfd2fb528;
/** The first of the sixteen magic numbers a skippable frame may start with. */
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50;

const readU32LE = (buf: Uint8Array, at: number): number =>
  (buf[at]! | (buf[at + 1]! << 8) | (buf[at + 2]! << 16) | (buf[at + 3]! << 24)) >>> 0;

/**
 * Classifies an in-memory zstd buffer by walking RFC 8878 frame and block headers synchronously:
 * - `"single"`: exactly one standard zstd frame covering the whole buffer (safe for `zstdDecompressSync`);
 * - `"multi"`: more than one valid frame, or at least one valid skippable frame (must stream);
 * - `"invalid"`: empty, truncated, reserved bits/block types, or unknown magic.
 */
export function classifyZstdBuffer(buf: Uint8Array): "single" | "multi" | "invalid" {
  const len = buf.length;
  if (len < 4) return "invalid";
  let at = 0;
  let frames = 0;
  let hasSkippable = false;
  while (at < len) {
    if (at + 4 > len) return "invalid";
    const magic = readU32LE(buf, at);
    if (magic === ZSTD_MAGIC) {
      if (at + 5 > len) return "invalid";
      const descriptor = buf[at + 4]!;
      // Bit 3 is RFC 8878 Reserved_Bit and must be zero.
      if ((descriptor & 8) !== 0) return "invalid";
      const singleSegment = (descriptor >> 5) & 1;
      const fcsFlag = descriptor >> 6;
      const fcsSize = fcsFlag === 0 ? singleSegment : 1 << fcsFlag;
      const dictFlag = descriptor & 3;
      const dictSize = dictFlag === 0 ? 0 : 1 << (dictFlag - 1);
      const checksum = (descriptor >> 2) & 1 ? 4 : 0;
      at += 5 + (singleSegment ? 0 : 1) + dictSize + fcsSize;
      if (at > len) return "invalid";
      for (;;) {
        if (at + 3 > len) return "invalid";
        const header = buf[at]! | (buf[at + 1]! << 8) | (buf[at + 2]! << 16);
        const type = (header >> 1) & 3;
        if (type === 3) return "invalid";
        // Raw (0) and Compressed (2) store Block_Size bytes; RLE (1) stores 1 byte.
        const stored = type === 1 ? 1 : header >>> 3;
        at += 3 + stored;
        if (at > len) return "invalid";
        if (header & 1) break;
      }
      at += checksum;
      if (at > len) return "invalid";
      frames += 1;
    } else if (magic >>> 4 === ZSTD_SKIPPABLE_MAGIC >>> 4) {
      if (at + 8 > len) return "invalid";
      at += 8 + readU32LE(buf, at + 4);
      if (at > len) return "invalid";
      frames += 1;
      hasSkippable = true;
    } else {
      return "invalid";
    }
  }
  return frames === 1 && !hasSkippable ? "single" : "multi";
}

/**
 * Follows a zstd stream's frames and blocks without decoding them, to tell whether the stream
 * stops where a frame does. Node 24's decoder throws on a frame cut short; Node 22's ends as if
 * the frame were whole. The layout is RFC 8878, section 3.1.
 */
function zstdFrameTracker() {
  type Field = "magic" | "descriptor" | "skippable" | "block" | "unknown";
  const bytes = Buffer.alloc(4);
  let field: Field = "magic";
  let want = 4;
  let have = 0;
  /** Bytes to pass over before the field starts. */
  let skip = 0;
  let checksum = 0;
  let frames = 0;
  const expect = (next: Field, size: number, after: number) => {
    field = next;
    want = size;
    have = 0;
    skip = after;
  };
  const read = () => {
    if (field === "magic") {
      const magic = bytes.readUInt32LE(0);
      if (magic === ZSTD_MAGIC) expect("descriptor", 1, 0);
      else if (magic >>> 4 === ZSTD_SKIPPABLE_MAGIC >>> 4) expect("skippable", 4, 0);
      else return expect("unknown", 0, 0);
      frames += 1;
    } else if (field === "skippable") {
      expect("magic", 4, bytes.readUInt32LE(0));
    } else if (field === "descriptor") {
      const descriptor = bytes[0]!;
      const singleSegment = (descriptor >> 5) & 1;
      const contentSize = descriptor >> 6 === 0 ? singleSegment : 1 << (descriptor >> 6);
      const dictionaryId = [0, 1, 2, 4][descriptor & 3]!;
      checksum = (descriptor >> 2) & 1 ? 4 : 0;
      expect("block", 3, (singleSegment ? 0 : 1) + dictionaryId + contentSize);
    } else {
      const header = bytes.readUIntLE(0, 3);
      const type = (header >> 1) & 3;
      if (type === 3) return expect("unknown", 0, 0);
      // A run-length block stores its one byte, whatever size it decodes to.
      const stored = type === 1 ? 1 : header >> 3;
      if (header & 1) expect("magic", 4, stored + checksum);
      else expect("block", 3, stored);
    }
  };
  return {
    write(chunk: Buffer) {
      let at = 0;
      while (at < chunk.length && field !== "unknown") {
        const passed = Math.min(skip, chunk.length - at);
        skip -= passed;
        at += passed;
        const taken = Math.min(want - have, chunk.length - at);
        chunk.copy(bytes, have, at, at + taken);
        have += taken;
        at += taken;
        if (skip === 0 && have === want) read();
      }
    },
    /** At least one frame, and nothing after the last one's end. */
    whole: () => field === "magic" && have === 0 && skip === 0 && frames > 0,
  };
}

/**
 * Decodes every frame of a zstd stream and passes each decoded buffer directly to `onChunk`,
 * reading the output as it comes so the decoder never holds more than its own buffer. Node's
 * decoder closes when a frame ends inside a chunk and drops the rest of that chunk, so the rest
 * goes to a new decoder. Throws on a stream that is empty or stops inside a frame.
 */
export async function decodeZstdFrames(
  input: AsyncIterable<Buffer>,
  onChunk: (chunk: Buffer) => void,
): Promise<void> {
  const tracker = zstdFrameTracker();
  let current = openZstdDecoder(onChunk);
  try {
    for await (const chunk of input) {
      tracker.write(chunk);
      let rest = chunk;
      while (rest.length > 0) {
        if (current.ended) {
          current.decoder.destroy();
          current = openZstdDecoder(onChunk);
        }
        const { decoder } = current;
        const before = decoder.bytesWritten;
        let written = false;
        decoder.write(rest, (error) => {
          if (error) current.failure ??= error;
          written = true;
          current.wake();
        });
        await waitUntil(current, () => written);
        const used = decoder.bytesWritten - before;
        if (used === 0) throw new Error("the zstd decoder read nothing");
        rest = rest.subarray(used);
        if (rest.length > 0) {
          await waitUntil(current, () => current.ended);
          decoder.destroy();
          current = openZstdDecoder(onChunk);
        }
      }
    }
    if (!tracker.whole()) throw new Error("the zstd stream is empty or stops inside a frame");
    if (!current.ended) {
      current.decoder.end();
      await waitUntil(current, () => current.ended);
    } else if (current.failure !== undefined) {
      throw current.failure;
    }
  } finally {
    current.decoder.destroy();
  }
}
