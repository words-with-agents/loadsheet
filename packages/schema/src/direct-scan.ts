// Generated from the Valibot schemas by test/generate.ts. Update with vp test packages/schema -u.
import {
  readVersion,
  readTimestamp,
  readReportSource,
  readWindow,
  readId,
  readCoverage,
  readRef,
  readScope,
  readManagedBy,
  readInventoryPath,
  readChars,
  readReportFindingsItemFrontmatterFilesItemStatus,
  readUsage,
} from "./direct.ts";
import * as checks from "./checks.ts";
import * as read from "./read.ts";
const readScanRejectedSkillsItem = /* @__PURE__ */ read.looseObj({
  harness: read.nonEmpty,
  item: readId,
  path: readInventoryPath,
});
const readScanItemsItemDigest = /* @__PURE__ */ read.pattern(/^[0-9a-f]{64}$/, 0);
const readScanItemsItemMemoryFolderDigest = /* @__PURE__ */ read.pattern(/^[a-f0-9]{64}$/, 0);
const readScanItemsItemMemoryLines = (x: unknown) => (x === null ? null : read.count(x));
const readScanItemsItemMemory = /* @__PURE__ */ read.looseObj(
  { lines: readScanItemsItemMemoryLines, bytes: read.count, files: read.count, stale: read.count },
  { folderDigest: readScanItemsItemMemoryFolderDigest, modified: read.day },
);
const readScanItemsItemDated = /* @__PURE__ */ read.looseObj({
  pressure: read.count,
  scaffolds: read.count,
  fossils: read.count,
});
const readScanItemsItem = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    readId(row.id);
    readRef(row.ref, strip);
    read.array(row.harnesses, read.string, strip);
    readScope(row.scope);
    readManagedBy(row.managedBy);
    readInventoryPath(row.path);
    readScanItemsItemDigest(row.digest);
    readChars(row.chars, strip);
    read.boolean(row.modelInvocable);
    out = row;
  } else
    out = {
      id: readId(row.id),
      ref: readRef(row.ref, strip),
      harnesses: read.array(row.harnesses, read.string, strip),
      scope: readScope(row.scope),
      managedBy: readManagedBy(row.managedBy),
      path: readInventoryPath(row.path),
      digest: readScanItemsItemDigest(row.digest),
      chars: readChars(row.chars, strip),
      modelInvocable: read.boolean(row.modelInvocable),
    };
  let size = 9;
  if (row.pack !== undefined) {
    out.pack = readReportSource(row.pack);
    size++;
  }
  if (row.reaches !== undefined) {
    out.reaches = read.array(row.reaches, readInventoryPath, strip);
    size++;
  }
  if (row.description !== undefined) {
    out.description = read.string(row.description);
    size++;
  }
  if (row.frontmatter !== undefined) {
    out.frontmatter = readReportFindingsItemFrontmatterFilesItemStatus(row.frontmatter);
    size++;
  }
  if (row.memory !== undefined) {
    out.memory = readScanItemsItemMemory(row.memory, strip);
    size++;
  }
  if (row.dated !== undefined) {
    out.dated = readScanItemsItemDated(row.dated, strip);
    size++;
  }
  if (row.missingReferences !== undefined) {
    out.missingReferences = read.count(row.missingReferences);
    size++;
  }
  if (!checks.itemId(out as never)) read.fail();
  if (!checks.itemDescription(out as never)) read.fail();
  if (!checks.memory(out as never)) read.fail();
  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== size) {
      if (strip === "inPlace")
        read.stripExtra(row, [
          "id",
          "ref",
          "harnesses",
          "scope",
          "pack",
          "managedBy",
          "path",
          "reaches",
          "digest",
          "chars",
          "modelInvocable",
          "description",
          "frontmatter",
          "memory",
          "dated",
          "missingReferences",
        ]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readScanSessionsItem = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    read.nonEmpty(row.harness);
    read.nonEmpty(row.via);
    read.count(row.sessions);
    read.count(row.fixedTokens);
    read.count(row.measured);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      harness: read.nonEmpty(row.harness),
      via: read.nonEmpty(row.via),
      sessions: read.count(row.sessions),
      fixedTokens: read.count(row.fixedTokens),
      measured: read.count(row.measured),
    };

  if (!checks.measured(out as never)) read.fail();
  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== 6) {
      if (strip === "inPlace")
        read.stripExtra(row, ["day", "harness", "via", "sessions", "fixedTokens", "measured"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readScanCellsItem = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    read.nonEmpty(row.harness);
    read.nonEmpty(row.via);
    readId(row.item);
    read.count(row.sessions);
    read.count(row.bare);
    read.count(row.chars);
    read.count(row.byModel);
    read.count(row.byUser);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      harness: read.nonEmpty(row.harness),
      via: read.nonEmpty(row.via),
      item: readId(row.item),
      sessions: read.count(row.sessions),
      bare: read.count(row.bare),
      chars: read.count(row.chars),
      byModel: read.count(row.byModel),
      byUser: read.count(row.byUser),
    };

  if (!checks.bare(out as never)) read.fail();
  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== 9) {
      if (strip === "inPlace")
        read.stripExtra(row, [
          "day",
          "harness",
          "via",
          "item",
          "sessions",
          "bare",
          "chars",
          "byModel",
          "byUser",
        ]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
export const readScan = /* @__PURE__ */ read.looseObj(
  {
    schema: readVersion,
    tool: read.nonEmpty,
    machine: read.nonEmpty,
    scannedAt: readTimestamp,
    window: readWindow,
    coverage: [readCoverage],
    items: [readScanItemsItem],
    sessions: [readScanSessionsItem],
    cells: [readScanCellsItem],
  },
  { rejectedSkills: [readScanRejectedSkillsItem], usage: readUsage },
);
