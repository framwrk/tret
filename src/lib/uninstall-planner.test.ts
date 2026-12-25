import type { UninstallAction, UninstallPlan, UninstallPlanner, UninstallVerification } from "./uninstall-planner";
import { VerifiedUninstallPlanner, formatUninstallPlan, inspectPath } from "./uninstall-planner";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { CleanupHome } from "./fixtures/cleanup";
import type { RecordV3 } from "../types";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { unclaimSharedPath } from "./claims";

function record(): RecordV3 {
  return {
    id: "rec-1",
    name: "mytool",
    source: "install",
    url: "https://example.com/install.sh",
    installedAt: "2026-10-09T00:00:00.000Z",
    executable: "/home/.local/bin/mytool",
    scriptSha256: "a".repeat(64),
    capture: {
      backend: "macos-heuristic",
      completeness: "heuristic",
      segments: [{ kind: "install", startedAt: "2026-10-09T00:00:00.000Z" }],
    },
    privilege: "user",
    caseSensitive: false,
    owned: [{ path: "/home/.local/bin/mytool", kind: "file", installedHash: "b".repeat(64) }],
    mutated: [],
    deleted: [],
  };
}

const h = (char: string): string => char.repeat(64);
const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const homes: CleanupHome[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) home.dispose();
});

/** A throwaway HOME plus a record factory whose executable is not claimed anywhere on disk. */
function testHome() {
  const home = new CleanupHome();
  homes.push(home);
  const at = (path: string): string => join(home.path, path);
  const target = (effects: Partial<RecordV3>): RecordV3 => ({ ...record(), executable: "", caseSensitive: true, owned: [], ...effects });
  return { home, at, target };
}

/** The decision for each path, in plan order, without the evidence a destructive action carries. */
function decisions(plan: UninstallPlan): string[][] {
  return plan.actions.map((action) => ["reason" in action ? `${action.action}: ${action.reason}` : action.action, action.path]);
}

/** One owned file holding `current`, recorded with the fingerprint of `installed`, approved for removal. */
async function approvedFile(installed: string, current: string) {
  const context = testHome();
  const file = context.at("tool");
  writeFileSync(file, current);
  const approved = await context.home.approved(
    context.target({ owned: [{ path: file, kind: "file", installedHash: sha256(installed) }] }),
    [file, "remove"],
  );
  return { ...context, file, approved };
}

describe("VerifiedUninstallPlanner fingerprints", () => {
  test("removes an owned file whose installed fingerprint still matches", async () => {
    const { home, file, approved } = await approvedFile("installed", "installed");
    const plan = await home.plan(approved);

    const evidence = approved.evidence![0]!;
    if (evidence.authority !== "user-approved") throw new Error("expected an approval");
    expect(plan.actions).toEqual([
      { action: "remove", path: file, kind: "file", plannedState: inspectPath(file), approval: evidence.approval },
    ]);
    expect(plan.incomplete).toBe(false);
  });

  test("a matching fingerprint without an approval is not removable, even with force", async () => {
    const { home, at, target } = testHome();
    writeFileSync(at("tool"), "installed");
    const unapproved = target({ owned: [{ path: at("tool"), kind: "file", installedHash: sha256("installed") }] });

    for (const force of [false, true]) {
      const plan = await home.plan(unapproved, { force });
      expect(plan.actions).toEqual([{ action: "conflict", path: at("tool"), reason: "unapproved" }]);
      expect(plan.incomplete).toBe(true);
    }
  });

  test("keeps a changed owned file and reports a modified conflict; force removes it", async () => {
    const { home, file, approved } = await approvedFile("installed", "changed");

    const kept = await home.plan(approved);
    expect(kept.actions).toEqual([{ action: "conflict", path: file, reason: "modified" }]);
    expect(kept.incomplete).toBe(true);

    const forced = await home.plan(approved, { force: true });
    expect(forced.actions).toMatchObject([{ action: "remove", path: file, kind: "file", plannedState: { hash: sha256("changed") } }]);
    expect(forced.incomplete).toBe(false);
  });

  test("an owned file with no recorded hash is unverified, not removed, even with force", async () => {
    const { home, at, target } = testHome();
    writeFileSync(at("tool"), "anything");

    for (const force of [false, true]) {
      const plan = await home.plan(target({ owned: [{ path: at("tool"), kind: "file" }] }), { force });
      expect(plan.actions).toEqual([{ action: "conflict", path: at("tool"), reason: "unverified" }]);
      expect(plan.incomplete).toBe(true);
    }
  });

  test("a migrated unknown-kind path is never removed, even with force", async () => {
    const { home, at, target } = testHome();
    writeFileSync(at("legacy"), "anything");
    const plan = await home.plan(target({ owned: [{ path: at("legacy"), kind: "unknown" }] }), { force: true });

    expect(plan.actions).toEqual([{ action: "conflict", path: at("legacy"), reason: "unverified" }]);
  });

  test("skips an already-absent owned path", async () => {
    const { home, at, target } = testHome();
    const plan = await home.plan(target({ owned: [{ path: at("gone"), kind: "file", installedHash: h("b") }] }));

    expect(plan.actions).toEqual([{ action: "skip", path: at("gone"), reason: "absent" }]);
    expect(plan.incomplete).toBe(false);
  });

  test("verifies a symlink by its recorded target, not the bytes it points at", async () => {
    const { home, at, target } = testHome();
    symlinkSync("installed-target", at("same"));
    symlinkSync("other-target", at("changed"));
    const approved = await home.approved(
      target({ owned: ["same", "changed"].map((name) => ({ path: at(name), kind: "symlink", linkTarget: "installed-target" })) }),
      [at("same"), "remove"],
      [at("changed"), "remove"],
    );

    const plan = await home.plan(approved);
    expect(plan.actions[0]).toMatchObject({ action: "remove", path: at("same"), kind: "symlink", plannedState: { linkTarget: "installed-target" } });
    expect(plan.actions[1]).toEqual({ action: "conflict", path: at("changed"), reason: "modified" });

    const forced = await home.plan(approved, { force: true });
    expect(forced.actions[1]).toMatchObject({ action: "remove", path: at("changed"), kind: "symlink", plannedState: { linkTarget: "other-target" } });
  });

  test("force does not remove a symlink whose target is unavailable", async () => {
    const { home, at, target } = testHome();
    symlinkSync("other-target", at("link"));
    const plan = await home.plan(target({ owned: [{ path: at("link"), kind: "symlink" }] }), { force: true });

    expect(plan.actions).toEqual([{ action: "conflict", path: at("link"), reason: "unverified" }]);
  });

  test("a recorded kind that no longer matches is a diverged conflict, even with force", async () => {
    const { home, file, approved } = await approvedFile("installed", "installed");
    rmSync(file);
    mkdirSync(file);

    for (const force of [false, true]) {
      const plan = await home.plan(approved, { force });
      expect(plan.actions).toEqual([{ action: "conflict", path: file, reason: "diverged" }]);
    }
  });
});

describe("VerifiedUninstallPlanner directories", () => {
  /** An approved owned directory holding one owned file. */
  async function approvedTree() {
    const context = testHome();
    const dir = context.at("dir");
    const tool = join(dir, "tool");
    mkdirSync(dir);
    writeFileSync(tool, "installed");
    const approved = await context.home.approved(
      context.target({
        owned: [
          { path: dir, kind: "directory" },
          { path: tool, kind: "file", installedHash: sha256("installed") },
        ],
      }),
      [dir, "remove"],
    );
    return { ...context, dir, tool, approved };
  }

  test("removes owned files before their owned directory, deepest first", async () => {
    const { home, dir, tool, approved } = await approvedTree();
    const plan = await home.plan(approved);

    expect(decisions(plan)).toEqual([
      ["remove", tool],
      ["remove", dir],
    ]);
    expect(plan.incomplete).toBe(false);
  });

  test("keeps an owned directory that still holds user files, even with force", async () => {
    const { home, dir, tool, approved } = await approvedTree();
    writeFileSync(join(dir, "user.txt"), "mine");

    for (const force of [false, true]) {
      const plan = await home.plan(approved, { force });
      expect(decisions(plan)).toEqual([
        ["remove", tool],
        ["conflict: not-empty", dir],
      ]);
      expect(plan.incomplete).toBe(true);
    }
  });

  test("a kept owned child blocks its parent directory from being removed", async () => {
    const { home, dir, tool, approved } = await approvedTree();
    writeFileSync(tool, "changed");

    const plan = await home.plan(approved);
    expect(decisions(plan)).toEqual([
      ["conflict: modified", tool],
      ["conflict: not-empty", dir],
    ]);
  });

  test("a shared home folder is never planned for removal, whatever this plan empties", async () => {
    const { home, at, target } = testHome();
    const files = [at(".cache/mytool"), at(".config/mytool")];
    for (const file of files) {
      mkdirSync(join(file, ".."));
      writeFileSync(file, "installed");
    }
    // The user's own entry carries the tool's name but was never recorded, so nothing matches it by name.
    mkdirSync(at(".config/nested"));
    writeFileSync(at(".config/nested/mytool"), "mine");
    const approved = await home.approved(
      target({
        owned: [
          { path: at(".cache"), kind: "directory" },
          { path: at(".config"), kind: "directory" },
          ...files.map((path) => ({ path, kind: "file" as const, installedHash: sha256("installed") })),
        ],
      }),
      [files[0]!, "remove"],
      [files[1]!, "remove"],
    );

    const plan = await home.plan(approved, { force: true });
    expect(decisions(plan)).toEqual([
      ["remove", files[0]!],
      ["remove", files[1]!],
      ["conflict: protected-root", at(".cache")],
      ["conflict: not-empty", at(".config")],
    ]);
    const result = await home.apply(plan);
    expect(result.removed).toEqual(files);
    expect(existsSync(at(".cache"))).toBe(true);
    expect(readFileSync(at(".config/nested/mytool"), "utf8")).toBe("mine");
  });
});

describe("VerifiedUninstallPlanner restore and delete", () => {
  /** A mutated file with an approved restore; `mode` is its recorded pre-install mode. */
  async function approvedMutation(mode?: number) {
    const context = testHome();
    const file = context.at("rc");
    writeFileSync(file, "installed");
    const beforeBlob = await context.home.blob("before");
    const approved = await context.home.approved(
      context.target({ mutated: [{ path: file, installedHash: sha256("installed"), beforeBlob, ...(mode === undefined ? {} : { mode }) }] }),
      [file, "restore"],
    );
    return { ...context, file, beforeBlob, approved };
  }

  test("restores a mutation only while the installed state still matches", async () => {
    const { home, file, beforeBlob, approved } = await approvedMutation();
    const plan = await home.plan(approved);
    expect(plan.actions).toEqual([
      { action: "restore", path: file, kind: "file", beforeBlob, plannedState: inspectPath(file), approval: expect.any(Object) },
    ]);

    writeFileSync(file, "user edit");
    const changed = await home.plan(approved);
    expect(changed.actions).toEqual([{ action: "conflict", path: file, reason: "diverged" }]);
  });

  test("a restore carries the recorded pre-install mode of a mutation", async () => {
    const { home, file, beforeBlob, approved } = await approvedMutation(0o640);
    const plan = await home.plan(approved);
    expect(plan.actions).toMatchObject([{ action: "restore", path: file, beforeBlob, mode: 0o640 }]);
  });

  test("restores a recorded deletion with its mode only while the path is still absent", async () => {
    const { home, at, target } = testHome();
    const beforeBlob = await home.blob("original");
    const approved = await home.approved(target({ deleted: [{ path: at("gone"), beforeBlob, mode: 0o600 }] }), [at("gone"), "restore"]);

    const plan = await home.plan(approved);
    expect(plan.actions).toMatchObject([
      { action: "restore", path: at("gone"), kind: "file", beforeBlob, mode: 0o600, plannedState: { exists: false } },
    ]);

    writeFileSync(at("gone"), "recreated");
    const recreated = await home.plan(approved);
    expect(recreated.actions).toEqual([{ action: "conflict", path: at("gone"), reason: "diverged" }]);
  });

  test("a mutation with no before-image blocks completion, whether or not it diverged", async () => {
    const { home, at, target } = testHome();
    const changed = target({ mutated: [{ path: at("rc"), installedHash: sha256("installed") }] });

    for (const content of ["installed", "user edit"]) {
      writeFileSync(at("rc"), content);
      const plan = await home.plan(changed);
      expect(plan.actions).toEqual([{ action: "conflict", path: at("rc"), reason: "restoration-unavailable" }]);
      expect(plan.incomplete).toBe(true);
    }
  });

  test("a deletion with no before-image blocks completion", async () => {
    const { home, at, target } = testHome();
    const plan = await home.plan(target({ deleted: [{ path: at("gone") }] }));

    expect(plan.actions).toEqual([{ action: "conflict", path: at("gone"), reason: "restoration-unavailable" }]);
    expect(plan.incomplete).toBe(true);
  });

  test.skipIf(process.getuid?.() === 0)("an unreadable mutation is reported as unreadable", async () => {
    const { home, file, approved } = await approvedMutation();
    chmodSync(file, 0o000);
    const plan = await home.plan(approved);

    expect(plan.actions).toEqual([{ action: "conflict", path: file, reason: "unreadable" }]);
  });
});

describe("inspectPath non-regular nodes", () => {
  test("reports a FIFO as present but unverifiable, without reading it", () => {
    const dir = mkdtempSync(join(tmpdir(), "tret-fifo-"));
    try {
      const fifo = join(dir, "pipe");
      expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);

      expect(inspectPath(fifo)).toMatchObject({ exists: true, uid: process.getuid?.() });
      expect(inspectPath(fifo).kind).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("VerifiedUninstallPlanner shared ownership", () => {
  test("another record claiming the path blocks removal even when forced", async () => {
    const { home, file, approved } = await approvedFile("installed", "installed");
    const other: RecordV3 = { ...approved, id: "rec-2", name: "other" };

    for (const force of [false, true]) {
      const plan = await home.plan(approved, { otherRecords: [other], force });
      expect(plan.actions).toEqual([{ action: "conflict", path: file, reason: "shared-owner" }]);
    }
  });

  test("another record claiming a mutation without a before-image is a shared conflict first", async () => {
    const { home, at, target } = testHome();
    writeFileSync(at("rc"), "installed");
    const mine = target({ mutated: [{ path: at("rc"), installedHash: sha256("installed") }] });
    const other: RecordV3 = { ...mine, id: "rec-2", name: "other" };

    // Force cannot relinquish another record's claim.
    for (const force of [false, true]) {
      const plan = await home.plan(mine, { otherRecords: [mine, other], force });
      expect(plan.actions).toEqual([{ action: "conflict", path: at("rc"), reason: "shared-owner" }]);
      expect(plan.incomplete).toBe(true);
    }

    // Dropping one claim leaves the remaining owner with a change it still cannot restore.
    const resolved = unclaimSharedPath(mine, at("rc"), [mine, other]);
    if (!resolved.ok) throw new Error("expected the shared claim to be resolved");
    const owner = await home.plan(other, { otherRecords: [resolved.record, other] });
    expect(owner.actions).toEqual([{ action: "conflict", path: at("rc"), reason: "restoration-unavailable" }]);
  });

  test("case-variant claims are shared only where a record's filesystem is case-insensitive (D10)", async () => {
    const { home, at, target } = testHome();
    writeFileSync(at("Tool"), "installed");
    const approved = await home.approved(
      target({ owned: [{ path: at("Tool"), kind: "file", installedHash: sha256("installed") }] }),
      [at("Tool"), "remove"],
    );
    const other: RecordV3 = {
      ...target({ owned: [{ path: at("tool"), kind: "file", installedHash: sha256("installed") }] }),
      id: "rec-2",
      name: "other",
    };

    // Both records are case-sensitive: the spellings name different files unless this disk folds them.
    const distinct = await home.plan(approved, { otherRecords: [other] });
    expect(decisions(distinct)).toEqual([[existsSync(at("tool")) ? "conflict: shared-owner" : "remove", at("Tool")]]);

    // The other record's filesystem was case-insensitive, so its claim names this same file.
    const othersInsensitive = await home.plan(approved, { otherRecords: [{ ...other, caseSensitive: false }] });
    expect(othersInsensitive.actions).toEqual([{ action: "conflict", path: at("Tool"), reason: "shared-owner" }]);

    // So does the planned record's own filesystem being case-insensitive.
    const selfInsensitive = await home.plan({ ...approved, caseSensitive: false }, { otherRecords: [other] });
    expect(selfInsensitive.actions).toEqual([{ action: "conflict", path: at("Tool"), reason: "shared-owner" }]);
  });
});

describe("VerifiedUninstallPlanner sudo awareness", () => {
  /** Plans an approved removal with the real inspection, replacing only the owner it reports. */
  async function requiresSudo(uid: number | undefined, privilege: RecordV3["privilege"]): Promise<boolean> {
    const { home, approved } = await approvedFile("installed", "installed");
    const inspect = (path: string): UninstallVerification => ({ ...inspectPath(path), uid });
    const plan = await new VerifiedUninstallPlanner(inspect).plan({ ...approved, privilege }, { home: home.path });
    expect(plan.actions).toMatchObject([{ action: "remove" }]);
    return plan.requiresSudo;
  }

  test("a root-privileged record with unknown ownership requires sudo", async () => {
    expect(await requiresSudo(undefined, "root")).toBe(true);
  });

  test("a root-owned path requires sudo only when this process cannot write it", async () => {
    expect(await requiresSudo(0, "user")).toBe(process.getuid?.() !== 0);
  });

  test("a user-owned path never requires sudo", async () => {
    expect(await requiresSudo(501, "user")).toBe(false);
  });
});

describe("dry-run parity", () => {
  test("planning is deterministic and dry-run enumerates the same actions as apply", async () => {
    const { home, at, target } = testHome();
    mkdirSync(at("dir"));
    mkdirSync(at("apps"));
    writeFileSync(at("dir/tool"), "installed");
    writeFileSync(at("apps/changed"), "changed");
    writeFileSync(at("rc"), "installed");
    const installedHash = sha256("installed");
    const beforeBlob = await home.blob("before");
    const approved = await home.approved(
      target({
        owned: [
          { path: at("dir"), kind: "directory" },
          { path: at("dir/tool"), kind: "file", installedHash },
          { path: at("apps/changed"), kind: "file", installedHash },
        ],
        mutated: [{ path: at("rc"), installedHash, beforeBlob }],
        deleted: [{ path: at("gone"), beforeBlob }],
      }),
      [at("dir"), "remove"],
      [at("rc"), "restore"],
      [at("gone"), "restore"],
    );

    const first = await home.plan(approved);
    expect(await home.plan(approved)).toEqual(first);

    // Every action is enumerated in both, in the same order, with only the verb differing. The
    // observed caveat leads the destructive lines, so a heuristic record is never shown as proven.
    expect(first.actions.map((action) => action.action)).toEqual(["remove", "conflict", "remove", "restore", "restore"]);
    expect(first.confidence).toBe("observed");
    expect(formatUninstallPlan(first, "dry-run")).toEqual([
      "note: these paths are observed, not proven to belong to this tool",
      `would remove ${at("dir/tool")} (observed, not proven)`,
      `conflict ${at("apps/changed")} (modified)`,
      `would remove ${at("dir")} (observed, not proven)`,
      `would restore ${at("rc")} (observed, not proven)`,
      `would restore ${at("gone")} (observed, not proven)`,
    ]);
    expect(formatUninstallPlan(first, "apply")).toEqual([
      "note: these paths are observed, not proven to belong to this tool",
      `remove ${at("dir/tool")} (observed, not proven)`,
      `keep ${at("apps/changed")} (modified)`,
      `remove ${at("dir")} (observed, not proven)`,
      `restore ${at("rc")} (observed, not proven)`,
      `restore ${at("gone")} (observed, not proven)`,
    ]);
  });

  test("a complete window still cannot supply per-object ownership proof", async () => {
    const { home, file, approved } = await approvedFile("installed", "installed");
    const plan = await home.plan({ ...approved, capture: { ...approved.capture, backend: "linux-fanotify", completeness: "complete" } });

    expect(plan.confidence).toBe("observed");
    expect(formatUninstallPlan(plan, "dry-run")).toEqual([
      "note: these paths are observed, not proven to belong to this tool",
      `would remove ${file} (observed, not proven)`,
    ]);
  });

  test("an observed plan with no destructive actions omits the caveat", async () => {
    const { home, file, approved } = await approvedFile("installed", "changed");
    const plan = await home.plan(approved);

    expect(formatUninstallPlan(plan, "dry-run")).toEqual([`conflict ${file} (modified)`]);
  });

  test("a detected action from an older plan still renders as not restored", () => {
    const plan: UninstallPlan = {
      recordId: "rec-1",
      tool: "mytool",
      actions: [
        { action: "detected", path: "/h/rc", kind: "mutated" },
        { action: "detected", path: "/h/gone", kind: "deleted" },
      ],
      confidence: "observed",
      requiresSudo: false,
      incomplete: false,
    };

    expect(formatUninstallPlan(plan, "apply")).toEqual([
      "detected /h/rc changed during install (not restored; no before-image was captured)",
      "detected /h/gone was removed during install (not restored; no before-image was captured)",
    ]);
  });
});

describe("unclaimSharedPath", () => {
  const sharedFile = "/h/bin/tool";

  function twoOwners(caseSensitive = true): { target: RecordV3; other: RecordV3 } {
    const entry = { path: sharedFile, kind: "file" as const, installedHash: h("b") };
    return {
      target: { ...record(), caseSensitive, owned: [entry] },
      other: { ...record(), id: "rec-2", name: "other", caseSensitive, owned: [entry] },
    };
  }

  test("drops one owned claim and names the remaining owner", () => {
    const { target, other } = twoOwners();

    const result = unclaimSharedPath(target, sharedFile, [target, other]);

    expect(result).toEqual({
      ok: true,
      record: { ...target, owned: [] },
      removed: ["owned"],
      remaining: [{ record: other, path: sharedFile, reason: "same-path" }],
    });
    // The input record is not mutated; the caller saves the returned record.
    expect(target.owned).toHaveLength(1);
  });

  test("drops mutated and deleted claims too, leaving the other record's evidence alone", () => {
    const target = {
      ...record(),
      caseSensitive: true,
      owned: [],
      mutated: [{ path: "/h/rc", installedHash: h("b") }],
      deleted: [{ path: "/h/gone" }],
    };
    const other = {
      ...record(),
      id: "rec-2",
      name: "other",
      caseSensitive: true,
      owned: [],
      mutated: [{ path: "/h/rc", installedHash: h("b") }],
      deleted: [{ path: "/h/gone" }],
    };

    expect(unclaimSharedPath(target, "/h/rc", [target, other])).toEqual({
      ok: true,
      record: { ...target, mutated: [], deleted: [{ path: "/h/gone" }] },
      removed: ["mutated"],
      remaining: [{ record: other, path: "/h/rc", reason: "same-path" }],
    });
    expect(unclaimSharedPath(target, "/h/gone", [target, other])).toEqual({
      ok: true,
      record: { ...target, mutated: [{ path: "/h/rc", installedHash: h("b") }], deleted: [] },
      removed: ["deleted"],
      remaining: [{ record: other, path: "/h/gone", reason: "same-path" }],
    });
    expect(other.mutated).toHaveLength(1);
    expect(other.deleted).toHaveLength(1);
  });

  test("refuses a path the selected record does not claim", () => {
    const { target, other } = twoOwners();
    expect(unclaimSharedPath(target, "/h/bin/elsewhere", [target, other])).toEqual({
      ok: false,
      reason: "not-claimed",
    });
  });

  test("refuses when the selected record is the only claimant", () => {
    const { target } = twoOwners();
    const unrelated = { ...record(), id: "rec-3", name: "unrelated", owned: [] };

    expect(unclaimSharedPath(target, sharedFile, [target, unrelated])).toEqual({
      ok: false,
      reason: "not-shared",
    });
  });

  test("case variants resolve only where D10 treats the spellings as one path", () => {
    const target = {
      ...record(),
      caseSensitive: true,
      owned: [{ path: "/h/bin/Tool", kind: "file" as const, installedHash: h("b") }],
    };
    const otherSensitive = {
      ...record(),
      id: "rec-2",
      name: "other",
      caseSensitive: true,
      owned: [{ path: "/h/bin/tool", kind: "file" as const, installedHash: h("b") }],
    };

    // Both filesystems are case-sensitive: the two spellings are different paths.
    expect(unclaimSharedPath(target, "/h/bin/tool", [target, otherSensitive])).toEqual({
      ok: false,
      reason: "not-claimed",
    });

    // The other record was on a case-insensitive filesystem, so its spelling is this same file.
    const otherInsensitive = { ...otherSensitive, caseSensitive: false };
    const result = unclaimSharedPath(target, "/h/bin/tool", [target, otherInsensitive]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record.owned).toEqual([]);
    expect(result.remaining).toEqual([{ record: otherInsensitive, path: "/h/bin/tool", reason: "same-path" }]);
  });

  test("a case-insensitive record drops a case variant when an exact claimant remains", () => {
    const target = {
      ...record(),
      caseSensitive: false,
      owned: [{ path: "/h/bin/Tool", kind: "file" as const, installedHash: h("b") }],
    };
    const other = {
      ...record(),
      id: "rec-2",
      name: "other",
      caseSensitive: true,
      owned: [{ path: "/h/bin/tool", kind: "file" as const, installedHash: h("b") }],
    };

    const result = unclaimSharedPath(target, "/h/bin/tool", [target, other]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record.owned).toEqual([]);
  });
});

describe("uninstall planner contract", () => {
  test("a plan can express remove, restore, skip, detected, and conflict", async () => {
    const stub: UninstallPlanner = {
      async plan(target: RecordV3): Promise<UninstallPlan> {
        const actions: UninstallAction[] = [
          {
            action: "remove",
            path: target.owned[0]?.path ?? "/home/.local/bin/mytool",
            kind: "file",
            plannedState: { exists: true, kind: "file", hash: h("b") },
          },
          {
            action: "restore",
            path: target.mutated[0]?.path ?? "/home/.zshrc",
            kind: "file",
            beforeBlob: "blob-1",
            plannedState: { exists: true, kind: "file", hash: h("b") },
          },
          { action: "skip", path: "/home/.mytool/gone", reason: "absent" },
          { action: "detected", path: "/home/.mytool/churn", kind: "mutated" },
          { action: "conflict", path: "/home/.mytool/edited", reason: "modified" },
        ];
        return {
          recordId: target.id,
          tool: target.name,
          actions,
          confidence: "observed",
          requiresSudo: false,
          incomplete: true,
        };
      },
    };
    const plan = await stub.plan(record());

    expect(plan.actions.map((action) => action.action)).toEqual(["remove", "restore", "skip", "detected", "conflict"]);
    expect(plan.incomplete).toBe(true);
    expect(plan.requiresSudo).toBe(false);
  });

  test("the action union discriminates by its action field", () => {
    const actions: UninstallAction[] = [{ action: "detected", path: "/home/.mytool/churn", kind: "mutated" }];
    const action = actions[0];
    if (!action) throw new Error("expected one action");

    switch (action.action) {
      case "remove":
      case "restore":
      case "skip":
      case "conflict":
        throw new Error("expected a detect-only action");
      case "detected":
        expect(action.kind).toBe("mutated");
        break;
    }
  });
});

describe("VerifiedUninstallPlanner node and metadata restoration", () => {
  test("plans recorded symlinks and empty directories only while their names stay absent", async () => {
    const { home, at, target } = testHome();
    const approved = await home.approved(
      target({
        deleted: [
          { path: at("link"), kind: "symlink", linkTarget: "../tool" },
          { path: at("dir"), kind: "directory", mode: 0o750 },
          { path: at("no-target"), kind: "symlink" },
          { path: at("no-mode"), kind: "directory" },
        ],
      }),
      [at("link"), "restore"],
      [at("dir"), "restore"],
    );

    const plan = await home.plan(approved);
    expect(plan.actions[0]).toMatchObject({ action: "restore", kind: "symlink", beforeKind: "symlink", linkTarget: "../tool", plannedState: { exists: false } });
    expect(plan.actions[1]).toMatchObject({ action: "restore", kind: "directory", beforeKind: "directory", mode: 0o750 });

    writeFileSync(at("dir"), "user file");
    expect(decisions(await home.plan(approved))).toEqual([
      ["restore", at("link")],
      ["conflict: diverged", at("dir")],
      ["conflict: restoration-unavailable", at("no-target")],
      ["conflict: restoration-unavailable", at("no-mode")],
    ]);
  });

  test("requires the recorded installed link text before replacing a retargeted symlink", async () => {
    const { home, at, target } = testHome();
    const path = at("link");
    symlinkSync("second", path);
    const entry = { path, kind: "symlink" as const, linkTarget: "first", installedKind: "symlink" as const, installedLinkTarget: "second" };
    const approved = await home.approved(target({ mutated: [entry] }), [path, "restore"]);

    const matching = await home.plan(approved);
    expect(matching.actions[0]).toMatchObject({ action: "restore", beforeKind: "symlink", linkTarget: "first", kind: "symlink" });
    const unknown = await home.plan({ ...approved, mutated: [{ ...entry, installedLinkTarget: undefined }] });
    expect(unknown.actions[0]).toEqual({ action: "conflict", path, reason: "unverified" });

    rmSync(path);
    symlinkSync("user", path);
    const changed = await home.plan(approved);
    expect(changed.actions[0]).toEqual({ action: "conflict", path, reason: "diverged" });
  });

  test("never replaces a directory and restores only its mode in place", async () => {
    const { home, at, target } = testHome();
    mkdirSync(at("modes"), { mode: 0o700 });
    mkdirSync(at("was-link"));
    const approved = await home.approved(
      target({
        mutated: [
          { path: at("modes"), kind: "directory", mode: 0o755, installedKind: "directory" },
          { path: at("was-link"), kind: "symlink", linkTarget: "x", installedKind: "directory" },
        ],
      }),
      [at("modes"), "restore"],
    );

    const plan = await home.plan(approved);
    expect(plan.actions[0]).toMatchObject({ action: "restore", path: at("modes"), kind: "directory", beforeKind: "mode", mode: 0o755 });
    expect(plan.actions[1]).toEqual({ action: "conflict", path: at("was-link"), reason: "restoration-unavailable" });
  });

  test("restores a file mode in place only when both fingerprints prove unchanged content", async () => {
    const { home, at, target } = testHome();
    writeFileSync(at("script"), "same");
    writeFileSync(at("edited"), "edited");
    const approved = await home.approved(
      target({
        mutated: [
          { path: at("script"), beforeHash: sha256("same"), installedHash: sha256("same"), mode: 0o644 },
          { path: at("edited"), beforeHash: sha256("same"), installedHash: sha256("edited"), mode: 0o644 },
        ],
      }),
      [at("script"), "restore"],
    );

    const plan = await home.plan(approved);
    expect(plan.actions[0]).toMatchObject({ action: "restore", path: at("script"), beforeKind: "mode", mode: 0o644 });
    expect(plan.actions[1]).toEqual({ action: "conflict", path: at("edited"), reason: "restoration-unavailable" });
  });
});
