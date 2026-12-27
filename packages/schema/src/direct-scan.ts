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
const readScanRejectedSkillsItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    harness: read.nonEmpty(row.harness),
    item: readId(row.item),
    path: readInventoryPath(row.path),
  };

  return read.loose(row, out, strip, 3);
};
const readScanItemsItemDigest = /* @__PURE__ */ read.pattern(/^[0-9a-f]{64}$/, 0);
const readScanItemsItemMemoryFolderDigest = /* @__PURE__ */ read.pattern(/^[a-f0-9]{64}$/, 0);
const readScanItemsItemMemoryLines = (x: unknown) => (x === null ? null : read.count(x));
const readScanItemsItemMemory = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    lines: readScanItemsItemMemoryLines(row.lines),
    bytes: read.count(row.bytes),
    files: read.count(row.files),
    stale: read.count(row.stale),
  };
  let size = 4;
  if (row.folderDigest !== undefined) {
    out.folderDigest = readScanItemsItemMemoryFolderDigest(row.folderDigest);
    size++;
  }
  if (row.modified !== undefined) {
    out.modified = read.day(row.modified);
    size++;
  }

  return read.loose(row, out, strip, size);
};
const readScanItemsItemDated = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    pressure: read.count(row.pressure),
    scaffolds: read.count(row.scaffolds),
    fossils: read.count(row.fossils),
  };

  return read.loose(row, out, strip, 3);
};
const readScanItemsItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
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
  read.check(out, checks.itemId);
  read.check(out, checks.itemDescription);
  read.check(out, checks.memory);
  return read.loose(row, out, strip, size);
};
const readScanSessionsItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    day: read.day(row.day),
    harness: read.nonEmpty(row.harness),
    via: read.nonEmpty(row.via),
    sessions: read.count(row.sessions),
    fixedTokens: read.count(row.fixedTokens),
    measured: read.count(row.measured),
  };

  read.check(out, checks.measured);
  return read.loose(row, out, strip, 6);
};
const readScanCellsItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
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

  read.check(out, checks.bare);
  return read.loose(row, out, strip, 9);
};
export const readScan = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    schema: readVersion(row.schema),
    tool: read.nonEmpty(row.tool),
    machine: read.nonEmpty(row.machine),
    scannedAt: readTimestamp(row.scannedAt),
    window: readWindow(row.window),
    coverage: read.array(row.coverage, readCoverage, strip),
    items: read.array(row.items, readScanItemsItem, strip),
    sessions: read.array(row.sessions, readScanSessionsItem, strip),
    cells: read.array(row.cells, readScanCellsItem, strip),
  };
  let size = 9;
  if (row.rejectedSkills !== undefined) {
    out.rejectedSkills = read.array(row.rejectedSkills, readScanRejectedSkillsItem, strip);
    size++;
  }
  if (row.usage !== undefined) {
    out.usage = readUsage(row.usage, strip);
    size++;
  }

  return read.loose(row, out, strip, size);
};
