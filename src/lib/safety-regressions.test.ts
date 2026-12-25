import { FakeFsInspector, MemoryBaseline, captureBaseline } from "./capture/linux/inspect";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { CleanupHome } from "./fixtures/cleanup";
import { MacosHeuristicCaptureBackend } from "./capture/macos/backend";
import type { RecordV3 } from "../types";
import { VerifiedUninstallPlanner } from "./uninstall-planner";
import { filesystemIdentity } from "./filesystem-identity";
import { join } from "node:path";
import { normalizeJournal } from "./journal/normalize";
import { reconstruct } from "./capture/linux/reconstruct";
import { tmpdir } from "node:os";

const hash = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
function record(path: string): RecordV3 {
  return {
    id: "safety",
    name: "fixture",
    source: "install",
    url: "https://example.com/fixture.sh",
    installedAt: new Date(0).toISOString(),
    executable: path,
    scriptSha256: hash("script"),
    capture: {
      backend: "linux-strace",
      completeness: "complete",
      segments: [{ kind: "install", startedAt: new Date(0).toISOString() }],
    },
    privilege: "user",
    caseSensitive: true,
    owned: [{ path, kind: "file", installedHash: hash("same bytes") }],
    mutated: [],
    deleted: [],
  };
}

test("a baseline omission and O_CREAT do not prove a new disposable file", async () => {
  const path = "/scope/excluded/existing";
  const result = await reconstruct({
    traced: { records: [{ op: "open", at: 1, path, created: true, truncated: true }], diagnostics: [], unsupported: [] },
    inspector: new FakeFsInspector([[path, { kind: "file", hash: hash("installed") }]]),
    baseline: new MemoryBaseline(),
    roots: ["/scope"],
    fallbackAt: 0,
  });
  const effects = normalizeJournal({
    journal: { backend: "linux-strace", completeness: "complete", events: result.events },
    backups: { enabled: false, sizeLimitBytes: 100 },
    caseSensitive: true,
  });
  expect(effects.owned).toEqual([]);
  expect(effects.mutated.map((entry) => entry.path)).toEqual([path]);
});

test("rename preserves the destination before-image instead of owning the destination", async () => {
  const from = "/scope/tmp";
  const to = "/scope/config";
  const baseline = new MemoryBaseline();
  baseline.setNode(to, { kind: "file", hash: hash("original"), size: 8, mode: 0o640 });
  const result = await reconstruct({
    traced: { records: [{ op: "rename", at: 1, from, to }], diagnostics: [], unsupported: [] },
    inspector: new FakeFsInspector([[to, { kind: "file", hash: hash("replacement") }]]),
    baseline,
    roots: ["/scope"],
    fallbackAt: 0,
  });
  const effects = normalizeJournal({
    journal: { backend: "linux-strace", completeness: "complete", events: result.events },
    backups: { enabled: true, sizeLimitBytes: 100 },
    availableBeforeImages: new Set([hash("original")]),
    caseSensitive: true,
  });
  expect(effects.owned).toEqual([]);
  expect(effects.mutated).toContainEqual({
    path: to,
    beforeHash: hash("original"),
    installedHash: hash("replacement"),
    beforeBlob: hash("original"),
    mode: 0o640,
  });
});

test("a parent symlink substitution cannot redirect removal of identical bytes", async () => {
  const home = new CleanupHome();
  try {
    const parent = join(home.path, "parent");
    const sentinel = join(home.path, "sentinel");
    const path = join(parent, "tool");
    mkdirSync(parent);
    mkdirSync(sentinel);
    writeFileSync(path, "same bytes");
    writeFileSync(join(sentinel, "tool"), "same bytes");
    const plan = await home.plan(await home.approved(record(path), [path, "remove"]));
    expect(plan.incomplete).toBe(false);
    renameSync(parent, join(home.path, "original-parent"));
    symlinkSync(sentinel, parent);
    const result = await home.apply(plan);
    expect(result.failed).toEqual([path]);
    expect(readFileSync(join(sentinel, "tool"), "utf8")).toBe("same bytes");
    expect(readFileSync(join(home.path, "original-parent/tool"), "utf8")).toBe("same bytes");
  } finally {
    home.dispose();
  }
});

test("force never bypasses another record's claim", async () => {
  const target = record("/scope/tool");
  const plan = await new VerifiedUninstallPlanner(() => ({ exists: true, kind: "file", hash: hash("same bytes") })).plan(
    target,
    {
      force: true,
      otherRecords: [target, { ...target, id: "other" }],
    },
  );
  expect(plan.actions).toEqual([{ action: "conflict", path: "/scope/tool", reason: "shared-owner" }]);
});

test("an identical-byte replacement is a different object after planning", async () => {
  const home = new CleanupHome();
  try {
    const path = join(home.path, "tool");
    writeFileSync(path, "same bytes");
    const plan = await home.plan(await home.approved(record(path), [path, "remove"]));
    expect(plan.incomplete).toBe(false);
    writeFileSync(join(home.path, "replacement"), "same bytes");
    renameSync(join(home.path, "replacement"), path);
    const result = await home.apply(plan);
    expect(result.failed).toEqual([path]);
    expect(readFileSync(path, "utf8")).toBe("same bytes");
  } finally {
    home.dispose();
  }
});

test("a dangling symlink ancestor is unverifiable, not an absent directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "tret-dangling-parent-"));
  try {
    symlinkSync(join(root, "missing"), join(root, "parent"));
    expect(filesystemIdentity(join(root, "parent", "child"))).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restoration rejects a parent substituted after an earlier action restored into it", async () => {
  const home = new CleanupHome();
  try {
    const parent = join(home.path, "parent");
    const first = join(parent, "one");
    const second = join(parent, "two");
    const outside = join(home.path, "unrelated");
    mkdirSync(parent);
    mkdirSync(outside);
    const blobs = [await home.blob("first before"), await home.blob("second before")];
    const target = {
      ...record(first),
      owned: [],
      deleted: [first, second].map((path, index) => ({ path, beforeBlob: blobs[index]! })),
    };
    const plan = await home.plan(await home.approved(target, [first, "restore"], [second, "restore"]));
    expect(plan.incomplete).toBe(false);
    const result = await home.apply(plan, async (id) => {
      if (id === blobs[1]) {
        renameSync(parent, join(home.path, "original"));
        symlinkSync(outside, parent);
      }
      return home.storage.getBlob(id);
    });
    expect(result.restored).toEqual([first]);
    expect(result.failed).toEqual([second]);
    expect(existsSync(join(outside, "two"))).toBe(false);
  } finally {
    home.dispose();
  }
});

test("Linux backups reject bytes that grew beyond the stat-time limit", async () => {
  const root = mkdtempSync(join(tmpdir(), "tret-growing-backup-"));
  try {
    const path = join(root, "config");
    writeFileSync(path, "a");
    const result = await captureBaseline([root], {
      backups: { enabled: true, sizeLimitBytes: 10 },
      read: async () => new Uint8Array(11),
    });
    expect(result.beforeImages.size).toBe(0);
    expect(result.baseline.kind(path)).toBe("file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const name of ["macos-heuristic", "linux-heuristic"]) {
  test(`${name} never reads sensitive before-images even for an explicit root`, async () => {
    const root = mkdtempSync(join(tmpdir(), "tret-private-safety-"));
    try {
      const secret = join(root, ".ssh", "id_fixture");
      mkdirSync(join(root, ".ssh"));
      writeFileSync(secret, "synthetic private key");
      const reads: string[] = [];
      const backend = new MacosHeuristicCaptureBackend({
        name,
        read: async (path) => {
          reads.push(path);
          return new Uint8Array(readFileSync(path));
        },
      });
      const session = await backend.start({
        pid: process.pid,
        privilege: "user",
        roots: [join(root, ".ssh")],
        backups: { enabled: true, sizeLimitBytes: 100 },
      });
      const journal = await session.stop();
      expect(reads).not.toContain(secret);
      expect(journal.beforeImages?.size ?? 0).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
