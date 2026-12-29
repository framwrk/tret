import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { DamagedOperationError } from "./operation-damage";
import { FileStorage } from "./store";
import { RecoveryRetentionError } from "./recovery-retention";
import { join } from "node:path";
import { tmpdir } from "node:os";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A store holding one completed receipt. */
async function fixture() {
  const homeDir = mkdtempSync(join(tmpdir(), "tret-operation-damage-"));
  homes.push(homeDir);
  const store = new FileStorage({ homeDir, gcGraceMs: 0 });
  const id = await store.withOperation(async () => store.operations.checkpoint(store.operations.begin("metadata"), { stage: "completed" }).id);
  return { store, id, path: join(store.operations.directory, `${id}.json`) };
}

function caught(work: () => unknown): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  return undefined;
}

test.each([
  ["capture", null],
  ["execution", null],
  ["baseline", [null]],
  ["application", null],
  ["priorRecords", [null]],
  ["checkpoint", null],
])("a receipt with malformed %s is damage, not a crash in the validator", async (field, value) => {
  const { store, id, path } = await fixture();
  const envelope = JSON.parse(readFileSync(path, "utf8"));
  envelope.inline[field] = value;
  envelope.bytes = Buffer.byteLength(JSON.stringify(envelope.inline));
  writeFileSync(path, JSON.stringify(envelope));
  for (const read of [() => store.operations.list(), () => store.operations.get(id)]) {
    const error = caught(read);
    expect(error).toBeInstanceOf(DamagedOperationError);
    expect((error as DamagedOperationError).path).toBe(path);
  }
});

test("a manifest above its format limit is damage", async () => {
  const { store, path } = await fixture();
  truncateSync(path, 16 * 1024 * 1024 + 1);
  expect(caught(() => store.operations.list())).toBeInstanceOf(DamagedOperationError);
});

test("the refusal does not quote the damaged content", async () => {
  const { store, path } = await fixture();
  writeFileSync(path, "secretvalue");
  expect(String(caught(() => store.operations.list()))).not.toContain("secretvalue");
});

test.skipIf(process.getuid?.() === 0)("an unreadable receipt keeps its permission error", async () => {
  const { store, path } = await fixture();
  chmodSync(path, 0);
  const error = caught(() => store.operations.list());
  expect(error).not.toBeInstanceOf(DamagedOperationError);
  expect(error).toMatchObject({ code: "EACCES" });
});

test("limits are still retention refusals, even when a receipt is also damaged", async () => {
  const { store, path } = await fixture();
  writeFileSync(path, "{");
  const limited = new FileStorage({ homeDir: store.homeDir, recoveryLimits: { maxBytes: 1024, maxEntries: 0, maxWorkMs: 30_000 } });
  expect(caught(() => limited.operations.list())).toBeInstanceOf(RecoveryRetentionError);
});

test("a damaged receipt keeps blocking new operations and blob collection", async () => {
  const { store, path } = await fixture();
  const blob = await store.putBlob(new TextEncoder().encode("possibly referenced"));
  writeFileSync(path, "{");
  await expect(store.withOperation(async () => {})).rejects.toBeInstanceOf(DamagedOperationError);
  await expect(store.gcUnreferenced()).rejects.toBeInstanceOf(DamagedOperationError);
  expect(await store.getBlob(blob.id)).toBeDefined();
  expect(readFileSync(path, "utf8")).toBe("{");
});
