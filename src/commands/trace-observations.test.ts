import { afterEach, expect, test } from "bun:test";
import { buildInspectReport, formatInspect } from "./inspect";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { FakeCaptureBackend } from "../lib/capture/fake";
import { FileStorage } from "../lib/store";
import type { RecordV3 } from "../types";
import { join } from "node:path";
import { operationSummary } from "../lib/operation-log";
import { resumeOperation } from "../lib/recovery";
import { tmpdir } from "node:os";
import { trace } from "./trace";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

test.each(["normal", "recovered"])(
  "%s trace retains skipped window facts without replacing installation evidence",
  async (phase) => {
    const home = mkdtempSync(join(tmpdir(), "tret-trace-observations-"));
    homes.push(home);
    const scope = join(home, "scope");
    mkdirSync(scope);
    const owned = join(scope, "owned"),
      mutated = join(scope, "mutated"),
      deleted = join(scope, "deleted"),
      shared = join(scope, "shared"),
      fresh = join(scope, "document"),
      sentinel = join(home, "REPLAYED");
    const program = join(home, "must-not-run");
    writeFileSync(program, `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o755 });
    const storage = new FileStorage({ homeDir: home });
    const blob = await storage.putBlob(new TextEncoder().encode("original"));
    const record: RecordV3 = {
      id: "fixture",
      name: "fixture",
      source: "install",
      url: "https://example.com/install.sh",
      installedAt: "2026-11-16",
      executable: owned,
      scriptSha256: hash("script"),
      privilege: "user",
      caseSensitive: true,
      owned: [{ path: owned, kind: "file", installedHash: hash("installed") }],
      mutated: [{ path: mutated, beforeHash: blob.id, beforeBlob: blob.id, installedHash: hash("installed"), mode: 0o640 }],
      deleted: [{ path: deleted, beforeHash: blob.id, beforeBlob: blob.id, mode: 0o600 }],
      capture: {
        backend: "install-backend",
        completeness: "partial",
        segments: [{ kind: "install", startedAt: "2026-11-16" }],
      },
    };
    const prior = await storage.saveRecord(record);
    const other = await storage.saveRecord({
      ...record,
      id: "other",
      name: "other",
      executable: shared,
      owned: [{ path: shared, kind: "file", installedHash: hash("shared") }],
      mutated: [],
      deleted: [],
    });
    const backend = new FakeCaptureBackend();
    for (const path of [owned, mutated])
      backend.push({
        type: "write",
        path,
        before: { kind: "file", hash: hash("installed"), size: 9 },
        after: { kind: "file", hash: hash("runtime"), size: 7 },
      });
    for (const path of [deleted, shared, fresh])
      backend.push({ type: "create", path, after: { kind: "file", hash: hash("runtime"), size: 7 } });
    const update = () => {
      for (const path of [owned, mutated, deleted, shared, fresh]) writeFileSync(path, "runtime");
    };
    if (phase === "normal")
      await trace("fixture", true, {
        storage,
        backend,
        roots: [scope],
        run: async () => {
          update();
          return 0;
        },
      });
    else {
      update();
      await storage.withOperation(async () => {
        let op = storage.operations.begin("trace", [prior]);
        op = storage.operations.checkpoint(op, {
          stage: "running",
          checkpoint: prior,
          execution: { recordId: prior.id, roots: [scope], executable: program },
        });
        const session = await backend.start({ pid: process.pid, privilege: "user", roots: [scope] });
        storage.operations.checkpoint(op, { stage: "captured", capture: await session.stop() });
      });
      const pending = storage.operations.list().find((op) => op.kind === "trace")!;
      await resumeOperation(storage, pending.id);
    }
    const records = await storage.loadRecords(),
      saved = records.find((entry) => entry.id === prior.id)!;
    expect(saved.owned.filter((entry) => entry.path !== fresh)).toEqual(prior.owned);
    expect(saved.mutated).toEqual(prior.mutated);
    expect(saved.deleted).toEqual(prior.deleted);
    expect(records.find((entry) => entry.id === other.id)).toEqual(other);
    const segment = saved.capture.segments.at(-1)!;
    expect(segment.observations).toEqual({
      omitted: 0,
      entries: [
        ...[deleted].map((path) => ({
          effect: "created" as const,
          path,
          kind: "file" as const,
          installedHash: hash("runtime"),
          disposition: "already-tracked" as const,
        })),
        { effect: "created", path: fresh, kind: "file", installedHash: hash("runtime"), disposition: "new-candidate" },
        { effect: "created", path: shared, kind: "file", installedHash: hash("runtime"), disposition: "claimed-by-other" },
        ...[mutated, owned].map((path) => ({
          effect: "modified" as const,
          path,
          beforeHash: hash("installed"),
          installedHash: hash("runtime"),
          disposition: "already-tracked" as const,
        })),
      ],
    });
    expect(saved.capture.segments[0]).toEqual(prior.capture.segments[0]);
    expect(saved.evidence.filter((entry) => entry.path === fresh).every((entry) => entry.authority === "none")).toBe(true);
    expect(new TextDecoder().decode(await storage.getBlob(blob.id))).toBe("original");
    const operation = storage.operations.list().find((op) => op.kind === "trace")!;
    expect(operationSummary(operation).capture?.observations).toEqual(segment.observations);
    const before = readFileSync(join(home, ".tret/records.json"));
    const report = await buildInspectReport(saved, records, { home, getBlob: (id) => storage.getBlob(id) });
    expect(formatInspect(report).join("\n")).toContain(`observed modified ${mutated} (already-tracked`);
    expect(readFileSync(join(home, ".tret/records.json"))).toEqual(before);
    expect(readFileSync(owned, "utf8")).toBe("runtime");
    expect(existsSync(sentinel)).toBe(false);
    const recordsPath = join(home, ".tret/records.json"),
      raw = JSON.parse(before.toString());
    raw.records.find((entry: RecordV3) => entry.id === saved.id).capture.segments.at(-1).observations.omitted = -1;
    const malformed = JSON.stringify(raw);
    writeFileSync(recordsPath, malformed);
    try {
      await expect(storage.loadRecords()).rejects.toThrow();
      expect(readFileSync(recordsPath, "utf8")).toBe(malformed);
    } finally {
      writeFileSync(recordsPath, before);
    }
    const receiptPath = join(storage.operations.directory, `${operation.id}.json`),
      receipt = readFileSync(receiptPath);
    const envelope = JSON.parse(receipt.toString());
    envelope.inline.capture.observations.entries[0].disposition = "approved";
    envelope.bytes = Buffer.byteLength(JSON.stringify(envelope.inline));
    writeFileSync(receiptPath, JSON.stringify(envelope));
    try {
      expect(() => storage.operations.get(operation.id)).toThrow("invalid operation evidence");
    } finally {
      writeFileSync(receiptPath, receipt);
    }
  },
);

test("default uninstall keeps approved trace candidates and reports their exact paths", async () => {
  const home = mkdtempSync(join(tmpdir(), "tret-runtime-retention-"));
  homes.push(home);
  const directory = join(home, "data");
  mkdirSync(directory);
  const document = join(directory, "document");
  const binary = join(home, "tool");
  writeFileSync(document, "runtime data");
  writeFileSync(binary, "installation bytes");
  const storage = new FileStorage({ homeDir: home });
  const prior = await storage.saveRecord({
    id: "tool", name: "tool", source: "install", url: "https://example.com/tool",
    installedAt: "2026-11-26", executable: binary, scriptSha256: hash("script"), privilege: "user", caseSensitive: true,
    owned: [{ path: binary, kind: "file", installedHash: hash("installation bytes") }, { path: directory, kind: "directory" }], mutated: [], deleted: [],
    capture: { backend: "fixture", completeness: "complete", segments: [{ kind: "install", startedAt: "2026-11-26", endedAt: "2026-11-26" }] },
  });
  await storage.saveRecord({
    ...prior, owned: [...prior.owned, { path: document, kind: "file", installedHash: hash("runtime data") }],
  }, "trace");
  async function run(args: string[]) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../index.ts"), ...args], {
      env: { ...process.env, HOME: home }, stdin: "ignore", stdout: "pipe", stderr: "ignore",
    });
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return { code, stdout };
  }
  for (const path of [binary, document, directory]) expect((await run(["approve", "tool", path, "--remove", "--yes"])).code).toBe(0);
  const result = await run(["uninstall", "tool", "--yes", "--json"]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    removed: [binary], retained: [{ path: document, reason: "runtime-observation" }, { path: directory, reason: "runtime-container" }],
  });
  expect(readFileSync(document, "utf8")).toBe("runtime data");
  expect((await storage.loadRecords())[0]?.owned.map(({ path }) => path)).toEqual([directory, document]);
  expect((await run(["uninstall", "tool", "--approved-only", "--yes"])).code).toBe(0);
  expect(existsSync(document)).toBe(false);
});

test.each(["normal", "recovered"])("%s trace never adds a path inside another record's managed root", async (phase) => {
  const home = mkdtempSync(join(tmpdir(), "tret-trace-managed-"));
  homes.push(home);
  const root = join(home, "other-root");
  const claimed = join(root, "releases", "1", "file");
  const fresh = join(home, "fresh");
  mkdirSync(join(root, "releases", "1"), { recursive: true });
  const storage = new FileStorage({ homeDir: home });
  const fixture = (id: string, overrides: Partial<RecordV3> = {}): RecordV3 => ({
    id, name: id, source: "install", url: "https://example.com/install.sh", installedAt: "2026-12-01",
    executable: join(home, `${id}-tool`), scriptSha256: hash("script"), privilege: "user", caseSensitive: true,
    owned: [], mutated: [], deleted: [],
    capture: { backend: "fixture", completeness: "complete", segments: [{ kind: "install", startedAt: "2026-12-01" }] },
    ...overrides,
  });
  const prior = await storage.saveRecord(fixture("a"));
  await storage.saveRecord(fixture("b", { managedInstall: { kind: "pi", layout: "releases-v1", root } }));
  const backend = new FakeCaptureBackend();
  for (const path of [claimed, fresh])
    backend.push({ type: "create", path, after: { kind: "file", hash: hash("runtime"), size: 7 } });
  const update = () => {
    for (const path of [claimed, fresh]) writeFileSync(path, "runtime");
  };
  if (phase === "normal")
    await trace("a", true, { storage, backend, roots: [home], run: async () => { update(); return 0; } });
  else {
    update();
    await storage.withOperation(async () => {
      let op = storage.operations.begin("trace", [prior]);
      op = storage.operations.checkpoint(op, {
        stage: "running", checkpoint: prior, execution: { recordId: prior.id, roots: [home], executable: prior.executable },
      });
      const session = await backend.start({ pid: process.pid, privilege: "user", roots: [home] });
      storage.operations.checkpoint(op, { stage: "captured", capture: await session.stop() });
    });
    await resumeOperation(storage, storage.operations.list().find((op) => op.kind === "trace")!.id);
  }
  const saved = (await storage.loadRecords()).find((entry) => entry.id === "a")!;
  expect(saved.owned.map((entry) => entry.path)).toEqual([fresh]);
  expect(saved.capture.segments.at(-1)!.observations!.entries.map((entry) => [entry.path, entry.disposition])).toEqual([
    [fresh, "new-candidate"],
    [claimed, "claimed-by-other"],
  ]);
});
