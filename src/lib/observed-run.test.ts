import { CaptureAttachError, type ObservedRunSettings, prepareObservedRun } from "./observed-run";
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { BeforeExecutionError } from "./session";
import type { CaptureBackend } from "./capture/backend";
import { CaptureConsentError } from "./capture/preflight";
import { FakeCaptureBackend } from "./capture/fake";
import { FileStorage } from "./store";
import type { OperationStage } from "./operation-log";
import type { RecordV3 } from "../types";
import { join } from "node:path";
import { resumeOperation } from "./recovery";
import { tmpdir } from "node:os";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const BACKUPS = { enabled: true, sizeLimitBytes: 1024 };
const before = new TextEncoder().encode("before");
const beforeId = new Bun.CryptoHasher("sha256").update(before).digest("hex");
const KINDS: ObservedRunSettings["kind"][] = ["install", "trace"];

/** A complete backend that holds one before-image and reports the created `tool` and edited `config`. */
function observing(scope: string, stop?: () => never): FakeCaptureBackend {
  const backend = new FakeCaptureBackend({ name: "strong" });
  backend.push({ type: "create", path: join(scope, "tool"), after: { kind: "file" } });
  backend.push({ type: "write", path: join(scope, "config"), before: { kind: "file", hash: beforeId, size: before.byteLength }, after: { kind: "file" } });
  const start = backend.start.bind(backend);
  backend.start = async (options) => {
    const session = await start(options);
    const beforeImages = new Map([[beforeId, before]]);
    return {
      ...session,
      beforeImages,
      baseline: [{ path: join(scope, "config"), kind: "file", presence: "present" }],
      stop: stop ?? (async () => ({ ...(await session.stop()), beforeImages })),
    };
  };
  return backend;
}

function unattachable(name: string): CaptureBackend & { starts: number } {
  return {
    name, completeness: "complete", starts: 0,
    async start() {
      this.starts++;
      throw new Error(`${name} cannot attach`);
    },
  };
}

async function fixture(kind: ObservedRunSettings["kind"]) {
  const home = mkdtempSync(join(tmpdir(), "tret-observed-run-"));
  homes.push(home);
  const scope = join(home, "scope");
  mkdirSync(scope);
  writeFileSync(join(scope, "config"), "before");
  const storage = new FileStorage({ homeDir: home, backups: BACKUPS });
  let record: RecordV3 = {
    id: "fixture", name: "fixture", source: "install", url: "https://example.com/install.sh", executable: join(scope, "tool"),
    installedAt: "2026-11-15", scriptSha256: "a".repeat(64), privilege: "user", caseSensitive: true,
    captureSettings: { enabled: true, backups: BACKUPS },
    capture: { backend: kind === "install" ? "pending" : "fixture", completeness: "partial", segments: [{ kind: "install", startedAt: "2026-11-15" }] },
    owned: [], mutated: [], deleted: [],
  };
  if (kind === "trace") record = await storage.saveRecord(record);
  const stages: OperationStage[] = [];
  const state = { runs: 0, onRun: async () => {}, killAfter: Infinity };
  const checkpoint = storage.operations.checkpoint.bind(storage.operations);
  const spy = spyOn(storage.operations, "checkpoint").mockImplementation((operation, change) => {
    if (stages.length >= state.killAfter) throw new Error("killed");
    const next = checkpoint(operation, change);
    stages.push(next.stage);
    return next;
  });
  const settings: ObservedRunSettings = {
    kind, storage, roots: [scope], caseSensitive: true, backups: BACKUPS,
    backend: observing(scope), fallbackBackend: new FakeCaptureBackend({ name: "weak", completeness: "heuristic" }),
    program: { run: async () => {
      state.runs++;
      writeFileSync(join(scope, "tool"), "tool");
      await state.onRun();
      return 0;
    } },
  };
  const run = (overrides: Partial<ObservedRunSettings> = {}) =>
    storage.withOperation(async () => (await prepareObservedRun({ ...settings, ...overrides })).run(record));
  /** Runs the window and publishes what it saw, the way both commands finish. */
  const runAndSave = () => storage.withOperation(async () => {
    const observed = await (await prepareObservedRun(settings)).run(record);
    await observed.save({
      ...record, owned: observed.effects.owned, mutated: observed.effects.mutated,
      capture: { ...record.capture, backend: "strong", segments: [...(kind === "trace" ? record.capture.segments : []), observed.segment] },
    }, { stage: "completed" });
    return observed;
  });
  const operation = () => storage.operations.list()[0]!;
  const staged = () => readdirSync(storage.objectsDir).filter((name) => name.startsWith("staged-"));
  return { home, scope, storage, record, state, stages, spy, run, runAndSave, operation, staged };
}

test.each(KINDS)("%s: baseline, pins and before-images are durable before the program starts", async (kind) => {
  const f = await fixture(kind);
  let seen;
  f.state.onRun = async () => {
    seen = f.operation();
    expect(await f.storage.getBlob(beforeId)).toEqual(before);
  };
  const observed = await f.run();
  expect(seen).toMatchObject({ kind, stage: "running", unknownSince: expect.any(String), pins: [beforeId], baseline: [{ path: join(f.scope, "config") }] });
  expect(f.state.runs).toBe(1);
  expect(observed.effects.owned.map((entry) => entry.path)).toEqual([join(f.scope, "tool")]);
  expect(observed.effects.mutated).toMatchObject([{ path: join(f.scope, "config"), beforeBlob: beforeId }]);
  expect(observed.segment).toMatchObject({ kind, backend: "strong", exitCode: 0, roots: [f.scope] });
  expect(observed.coverage).toMatchObject({ backend: "strong", completeness: "complete" });
});

test.each(KINDS)("%s: a failed barrier refuses without fallback and discards staged before-images", async (kind) => {
  const f = await fixture(kind);
  spyOn(f.storage, "putBlobs").mockRejectedValue(new Error("disk full"));
  const backend = observing(f.scope);
  const start = backend.start.bind(backend);
  backend.start = async (options) => {
    writeFileSync(join(options.beforeImageStaging!, `staged-${process.pid}-${crypto.randomUUID()}.tmp`), "abandoned", { mode: 0o600 });
    return start(options);
  };
  const fallbackBackend = new FakeCaptureBackend({ completeness: "heuristic" });
  await expect(f.run({ backend, fallbackBackend, allowWeakerCapture: true })).rejects.toBeInstanceOf(BeforeExecutionError);
  expect(f.state.runs).toBe(0);
  expect(fallbackBackend.starts).toHaveLength(0);
  expect(f.staged()).toEqual([]);
  expect(f.operation()).toMatchObject({ stage: "partial", reason: expect.stringContaining("was not run: pre-execution persistence failed: disk full") });
});

test.each(KINDS)("%s: weaker capture after an attach failure needs its own consent", async (kind) => {
  const refused = await fixture(kind);
  const fallbackBackend = new FakeCaptureBackend({ name: "weak", completeness: "heuristic" });
  await expect(refused.run({ backend: unattachable("strong"), fallbackBackend })).rejects.toBeInstanceOf(CaptureConsentError);
  expect(refused.state.runs).toBe(0);
  expect(fallbackBackend.starts).toHaveLength(0);
  expect(refused.operation().stage).toBe("partial");

  const accepted = await fixture(kind);
  const observed = await accepted.run({ backend: unattachable("strong"), fallbackBackend, allowWeakerCapture: true });
  expect(accepted.state.runs).toBe(1);
  expect(observed.coverage).toMatchObject({ backend: "weak", completeness: "heuristic" });
});

test("a trace no backend can observe never runs the tool", async () => {
  const f = await fixture("trace");
  await expect(f.run({ backend: unattachable("strong"), fallbackBackend: unattachable("weak"), allowWeakerCapture: true })).rejects.toBeInstanceOf(CaptureAttachError);
  expect(f.state.runs).toBe(0);
  expect(f.operation()).toMatchObject({ stage: "partial", reason: "tool was not run because both capture backends failed to attach" });
});

test("an install no backend can observe runs once on metadata snapshots", async () => {
  const f = await fixture("install");
  const observed = await f.run({ backend: unattachable("strong"), fallbackBackend: unattachable("weak"), allowWeakerCapture: true });
  expect(f.state.runs).toBe(1);
  expect(observed.effects.owned).toMatchObject([{ path: join(f.scope, "tool"), kind: "file", installedHash: expect.any(String) }]);
  expect(observed.coverage).toMatchObject({ backend: "none", completeness: "heuristic" });
  expect(observed.segment).toMatchObject({ kind: "install", backend: "none", roots: [f.scope], partialReason: "capture disabled for this install" });
  // Without a journal, recovery depends on the paths already being on the checkpointed record.
  expect(f.operation().checkpoint?.owned).toMatchObject([{ path: join(f.scope, "tool"), kind: "unknown" }]);
});

test("disabled capture cannot run on another permission", async () => {
  const f = await fixture("install");
  await expect(f.run({ capture: false })).rejects.toBeInstanceOf(CaptureConsentError);
  expect(f.state.runs).toBe(0);
  expect(f.storage.operations.list()).toEqual([]);
});

test.each(KINDS)("%s: a capture failure after execution is reported and never reruns the program", async (kind) => {
  const f = await fixture(kind);
  const fallbackBackend = new FakeCaptureBackend({ completeness: "heuristic" });
  const observed = await f.run({ backend: observing(f.scope, () => { throw new Error("close failed"); }), fallbackBackend, allowWeakerCapture: true });
  expect(f.state.runs).toBe(1);
  expect(fallbackBackend.starts).toHaveLength(0);
  expect(observed.captureError).toBeInstanceOf(Error);
  expect(observed.exitCode).toBe(0);
  expect(observed.coverage).toMatchObject({ completeness: "partial", partialReason: expect.stringContaining("close failed") });
});

test("abandon closes the receipt without publishing a record", async () => {
  const f = await fixture("install");
  await f.storage.withOperation(async () => (await f.run()).abandon("nothing to record"));
  expect(f.operation()).toMatchObject({ stage: "partial", reason: "nothing to record", capture: { events: [{}, {}] } });
  expect(await f.storage.loadRecords()).toEqual([]);
});

// Each position is one durable checkpoint; a kill after it must leave `tret recover` the same choices.
const SEQUENCE: Record<ObservedRunSettings["kind"], OperationStage[]> = {
  install: ["prepared", "prepared", "running", "captured", "captured", "captured", "completed"],
  trace: ["prepared", "prepared", "running", "captured", "captured", "completed"],
};

test.each(KINDS)("%s: the checkpoint sequence is stable", async (kind) => {
  const f = await fixture(kind);
  await f.runAndSave();
  expect(f.stages).toEqual(SEQUENCE[kind]);
  expect((await f.storage.loadRecords())[0]).toMatchObject({ owned: [{ path: join(f.scope, "tool") }], mutated: [{ beforeBlob: beforeId }] });
});

test.each(KINDS.flatMap((kind) => SEQUENCE[kind].slice(0, -1).map((stage, index) => [kind, index + 1, stage] as const)))(
  "%s: killed after checkpoint %i (%s), recovery keeps the evidence and never runs the program",
  async (kind, survived, stage) => {
    const f = await fixture(kind);
    f.state.killAfter = survived;
    const save = spyOn(f.storage, "saveRecord").mockRejectedValue(new Error("killed"));
    await expect(f.runAndSave()).rejects.toThrow("killed");
    f.spy.mockRestore();
    save.mockRestore();
    const runs = f.state.runs;
    expect(runs).toBe(stage === "prepared" ? 0 : 1);
    expect(f.operation().stage).toBe(stage);

    const storage = new FileStorage({ homeDir: f.home, backups: BACKUPS });
    expect((await resumeOperation(storage, f.operation().id)).stage).toBe("partial");
    expect(f.state.runs).toBe(runs);
    const saved = (await storage.loadRecords())[0];
    if (stage === "prepared" || (kind === "trace" && stage === "running")) {
      // Nothing about this run is known yet, so nothing is published over the prior state.
      expect(saved).toEqual(kind === "trace" ? f.record as typeof saved : undefined);
      return;
    }
    expect(saved?.capture.completeness).toBe("partial");
    expect(saved?.owned.map((entry) => entry.path)).toEqual(stage === "captured" ? [join(f.scope, "tool")] : []);
    expect(saved?.mutated.map((entry) => entry.beforeBlob)).toEqual(stage === "captured" ? [beforeId] : []);
    // Killed while running: the program's file exists, but nothing durable says so, and recovery admits it.
    expect(existsSync(join(f.scope, "tool"))).toBe(true);
    expect(saved?.capture.segments.at(-1)?.partialReason).toContain("only durable checkpoints are available");
  },
);
