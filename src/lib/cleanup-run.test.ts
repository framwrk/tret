import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { ApplianceOutcome } from "./removal";
import { FileStorage } from "./store";
import type { RecordV3 } from "../types";
import { buildCleanupPlan } from "./cleanup-plan";
import { cleanupSnapshot } from "./cleanup-authority";
import { join } from "node:path";
import { resumeOperation } from "./recovery";
import { runCleanup } from "./cleanup-run";
import { tmpdir } from "node:os";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** Two owned files in separate directories, each with a real object-bound removal approval. */
async function fixture(change: (record: RecordV3, storage: FileStorage, home: string) => Promise<void> | void = () => {}) {
  const home = mkdtempSync(join(tmpdir(), "tret-cleanup-run-"));
  homes.push(home);
  const storage = new FileStorage({ homeDir: home });
  const first = join(home, "bin", "fixture");
  const second = join(home, "share", "data");
  mkdirSync(join(home, "bin"));
  mkdirSync(join(home, "share"));
  writeFileSync(first, "first");
  writeFileSync(second, "second");
  const record: RecordV3 = {
    id: "fixture", name: "fixture", source: "install", url: "https://example.com/install.sh",
    installedAt: "2026-11-11T00:00:00Z", executable: first, scriptSha256: "a".repeat(64), privilege: "user", caseSensitive: true,
    owned: [
      { path: first, kind: "file", installedHash: hash("first") },
      { path: second, kind: "file", installedHash: hash("second") },
    ],
    mutated: [], deleted: [],
    capture: {
      backend: "linux-strace", completeness: "complete",
      segments: [{ kind: "install", startedAt: "2026-11-11T00:00:00Z", endedAt: "2026-11-11T00:00:01Z" }],
    },
  };
  await change(record, storage, home);
  return { home, storage, first, second, record: await approveAll(storage, await storage.saveRecord(record)) };
}

async function approveAll(storage: FileStorage, record: RecordV3, except: string[] = []) {
  return storage.saveRecord({
    ...record,
    evidence: record.evidence!.map((entry) => except.includes(entry.path) ? { ...entry, authority: "none" as const, approval: undefined } : {
      ...entry,
      authority: "user-approved" as const,
      approval: {
        action: entry.section === "owned" ? "remove" as const : "restore" as const,
        approvedAt: "2026-11-11T00:00:00Z", current: cleanupSnapshot(entry.path),
      },
    }),
  });
}

async function planFor(storage: FileStorage, record: RecordV3, options: { approvedOnly?: boolean; retainRuntime?: boolean; force?: boolean } = {}) {
  const { plan } = await buildCleanupPlan(record, await storage.loadRecords(), {
    home: storage.homeDir, getBlob: (id) => storage.getBlob(id), ...options,
  });
  expect(plan.incomplete).toBe(false);
  return plan;
}

/** Runs `act` once, after the cursor for action `index` is durable and before its native action. */
function beforeAction(storage: FileStorage, index: number, act: () => void) {
  const checkpoint = storage.operations.checkpoint.bind(storage.operations);
  let done = false;
  storage.operations.checkpoint = (operation, change) => {
    const next = checkpoint(operation, change);
    if (!done && change.stage === undefined && change.application?.nextAction === index && !change.application.native?.[index]) {
      done = true;
      act();
    }
    return next;
  };
}

/** Every later checkpoint fails, as after a crash: nothing past this point becomes durable. */
function interrupt(storage: FileStorage, index: number) {
  beforeAction(storage, index, () => {
    storage.operations.checkpoint = () => { throw new Error("interrupted"); };
    throw new Error("interrupted");
  });
}

const replacementFor = (record: RecordV3) => ({
  checkpoint: { ...record, revision: undefined, evidence: undefined, executable: "", owned: [] } as RecordV3,
  execution: { recordId: record.id, roots: ["/tmp"] },
});

test("a complete run reports what it did, drops the record and closes the receipt", async () => {
  const { storage, record, first, second } = await fixture();
  const plan = await planFor(storage, record);
  const reported: ApplianceOutcome[] = [];
  const result = await storage.withOperation(() => runCleanup(storage, { record, plan, report: (outcomes) => reported.push(...outcomes) }));
  expect(result.status).toBe("completed");
  expect(existsSync(first) || existsSync(second)).toBe(false);
  expect(reported.map(({ path, outcome }) => [path, outcome]).sort()).toEqual([[first, "removed"], [second, "removed"]]);
  expect(await storage.loadRecords()).toEqual([]);
  expect(storage.operations.list()).toEqual([result.operation]);
  expect(result.operation).toMatchObject({ kind: "uninstall", stage: "completed", application: { nextAction: 2 } });
});

test("a path the plan already announced as absent is not reported again", async () => {
  const { storage, record, first, second } = await fixture();
  rmSync(second);
  const plan = await planFor(storage, record);
  const reported: ApplianceOutcome[] = [];
  const result = await storage.withOperation(() => runCleanup(storage, { record, plan, report: (outcomes) => reported.push(...outcomes) }));
  expect(reported).toEqual([{ path: first, outcome: "removed" }]);
  expect(result.outcomes).toHaveLength(2);
  expect(await storage.loadRecords()).toEqual([]);
});

test("capture gaps leave a finished run unresolved with a partial receipt", async () => {
  const { storage, record } = await fixture((draft) => { draft.capture.completeness = "partial"; });
  const plan = await planFor(storage, record);
  const result = await storage.withOperation(() => runCleanup(storage, { record, plan }));
  expect(result.status).toBe("unresolved");
  expect(result.operation.stage).toBe("partial");
  expect(result.operation.reason).toContain("capture gaps");
  expect(await storage.loadRecords()).toEqual([]);
});

test("an approved subset completes and keeps the record for what it retained", async () => {
  const { storage, record: approved, first, second } = await fixture();
  const record = await approveAll(storage, approved, [second]);
  const plan = await planFor(storage, record, { approvedOnly: true });
  const result = await storage.withOperation(() => runCleanup(storage, { record, plan }));
  expect(result.status).toBe("completed");
  expect(existsSync(first)).toBe(false);
  expect(existsSync(second)).toBe(true);
  expect((await storage.loadRecords())[0]).toMatchObject({ executable: "", owned: [{ path: second }] });
});

test.each(["uninstall", "replace"] as const)(
  "a file swapped during %s closes a partial receipt and advises the recovery that unblocks the store",
  async (kind) => {
    const { storage, record, first, second } = await fixture();
    const plan = await planFor(storage, record, kind === "replace" ? { force: true, retainRuntime: false } : {});
    const swapped = plan.actions[0]!.path;
    beforeAction(storage, 0, () => {
      writeFileSync(`${swapped}.new`, "later user work");
      renameSync(`${swapped}.new`, swapped);
    });
    const result = await storage.withOperation(() =>
      runCleanup(storage, { record, plan, ...(kind === "replace" ? { replacement: replacementFor(record) } : {}) }));
    if (result.status !== "incomplete") throw new Error(`unexpected ${result.status}`);
    expect(result.operation).toMatchObject({ kind, stage: "partial" });
    expect(result.advice).toContain(`tret recover ${result.operation.id} --discard --yes`);
    expect(result.advice).not.toContain("retry");
    expect(readFileSync(swapped, "utf8")).toBe("later user work");
    // The other approved action still ran, and only the survivor stays tracked.
    expect(existsSync(swapped === first ? second : first)).toBe(false);
    expect((await storage.loadRecords())[0]?.owned.map((entry) => entry.path)).toEqual([swapped]);

    await expect(storage.withOperation(async () => {})).rejects.toThrow("explicit recovery");
    await storage.withOperation(async () => storage.operations.discard(result.operation.id), true);
    await storage.withOperation(async () => {});
  },
);

test.each(["uninstall", "replace"] as const)("%s suggests a retry when nothing blocks one, and that retry completes", async (kind) => {
  const { home, storage, record, second } = await fixture();
  const options = kind === "replace" ? { force: true, retainRuntime: false } : {};
  const replacement = kind === "replace" ? { replacement: replacementFor(record) } : {};
  const plan = await planFor(storage, record, options);
  // Without a parent directory the native action refuses before it writes a cursor.
  beforeAction(storage, plan.actions.findIndex((action) => action.path === second), () => rmSync(join(home, "share"), { recursive: true }));
  const result = await storage.withOperation(() => runCleanup(storage, { record, plan, ...replacement }));
  if (result.status !== "incomplete") throw new Error(`unexpected ${result.status}`);
  expect(result.operation.stage).toBe("partial");
  expect(result.advice).toContain("again to retry");

  const remaining = (await storage.loadRecords())[0]!;
  const again = await planFor(storage, remaining, options);
  expect((await storage.withOperation(() => runCleanup(storage, { record: remaining, plan: again, ...replacement }))).status).toBe("completed");
  expect(await storage.loadRecords()).toEqual([]);
});

test("a lost before-image does not suggest a retry that would be refused", async () => {
  let blob = "";
  const { home, storage, record } = await fixture(async (draft, store, root) => {
    const config = join(root, "config");
    writeFileSync(config, "after");
    blob = (await store.putBlob(new TextEncoder().encode("before"))).id;
    draft.mutated = [{ path: config, installedHash: hash("after"), beforeHash: blob, beforeBlob: blob, mode: 0o600 }];
  });
  const plan = await planFor(storage, record);
  const index = plan.actions.findIndex((action) => action.action === "restore");
  beforeAction(storage, index, () => rmSync(join(storage.objectsDir, blob)));
  const result = await storage.withOperation(() => runCleanup(storage, { record, plan }));
  if (result.status !== "incomplete") throw new Error(`unexpected ${result.status}`);
  expect(result.operation.stage).toBe("partial");
  expect(result.advice).toContain("tret inspect fixture");
  expect(result.advice).not.toContain("retry");
  expect(readFileSync(join(home, "config"), "utf8")).toBe("after");
});

test("a finished replacement cleanup drops the old record and stays open for the installer", async () => {
  const { storage, record, first } = await fixture();
  const plan = await planFor(storage, record, { force: true, retainRuntime: false });
  await storage.withOperation(async () => {
    const result = await runCleanup(storage, { record, plan, replacement: replacementFor(record) });
    expect(result.status).toBe("completed");
    expect(result.operation).toMatchObject({ kind: "replace", stage: "applying", execution: { recordId: record.id } });
    expect(result.operation.priorRecords[0]?.owned).toEqual(record.owned);
    expect(storage.operations.checkpoint(result.operation, { stage: "running" }).stage).toBe("running");
  });
  expect(existsSync(first)).toBe(false);
  expect(await storage.loadRecords()).toEqual([]);
});

test.each(["uninstall", "replace"] as const)("an interrupted %s stays resumable and keeps its finished actions", async (kind) => {
  const { home, storage, record } = await fixture();
  const plan = await planFor(storage, record, kind === "replace" ? { force: true, retainRuntime: false } : {});
  const [done, pending] = plan.actions.map((action) => action.path) as [string, string];
  interrupt(storage, 1);
  await expect(storage.withOperation(() =>
    runCleanup(storage, { record, plan, ...(kind === "replace" ? { replacement: replacementFor(record) } : {}) }))).rejects.toThrow("interrupted");
  expect(existsSync(done)).toBe(false);
  expect(existsSync(pending)).toBe(true);

  const fresh = new FileStorage({ homeDir: home });
  const operation = fresh.operations.list()[0]!;
  expect(operation).toMatchObject({ stage: "applying", application: { nextAction: 1, outcomes: [{ path: done, outcome: "removed" }] } });
  writeFileSync(done, "written after the interruption");
  const receipt = await resumeOperation(fresh, operation.id);
  expect(existsSync(pending)).toBe(false);
  expect(readFileSync(done, "utf8")).toBe("written after the interruption");
  // A replacement keeps its record, because the installer that would have replaced it never ran.
  expect(receipt.stage).toBe(kind === "replace" ? "partial" : "completed");
  expect((await fresh.loadRecords()).map((entry) => entry.owned)).toEqual(kind === "replace" ? [[]] : []);
});

test("a run with nothing to do closes its receipt without an application", async () => {
  const { storage, record } = await fixture((draft) => { draft.executable = ""; draft.owned = []; });
  const plan = await planFor(storage, record);
  const result = await storage.withOperation(() => runCleanup(storage, { record, plan }));
  expect(result).toMatchObject({ status: "completed", outcomes: [] });
  expect(result.operation.application).toBeUndefined();
  expect(await storage.loadRecords()).toEqual([]);
});
