import { afterEach, describe, expect, test } from "bun:test";
import { applyUninstallPlan, reduceRecordForRetry } from "./removal";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { CleanupHome } from "./fixtures/cleanup";
import type { RecordV3 } from "../types";
import type { UninstallPlan } from "./uninstall-planner";
import { inspectPath } from "./uninstall-planner";
import { join } from "node:path";

const homes: CleanupHome[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) home.dispose();
});

function testHome(): CleanupHome {
  const home = new CleanupHome();
  homes.push(home);
  return home;
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function linkExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function record(overrides: Partial<RecordV3> = {}): RecordV3 {
  return {
    id: "rec-1",
    name: "mytool",
    source: "install",
    url: "https://example.com/install.sh",
    installedAt: "2026-10-09T00:00:00.000Z",
    executable: "",
    scriptSha256: "a".repeat(64),
    capture: {
      backend: "macos-heuristic",
      completeness: "heuristic",
      segments: [{ kind: "install", startedAt: "2026-10-09T00:00:00.000Z" }],
    },
    privilege: "user",
    caseSensitive: true,
    owned: [],
    mutated: [],
    deleted: [],
    ...overrides,
  };
}

/** A file the install created, whatever it holds now. */
function ownedFile(path: string, installed: string): RecordV3 {
  return record({ owned: [{ path, kind: "file", installedHash: sha256(installed) }] });
}

function ownedLink(path: string, linkTarget: string): RecordV3 {
  return record({ owned: [{ path, kind: "symlink", linkTarget }] });
}

describe("applyUninstallPlan removals", () => {
  test("removes a file whose fingerprint matched at plan and apply time", async () => {
    const home = testHome();
    const file = join(home.path, "tool");
    writeFileSync(file, "installed");
    const target = await home.approved(ownedFile(file, "installed"), [file, "remove"]);

    const plan = await home.plan(target);
    expect(plan.actions).toMatchObject([{ action: "remove", path: file, kind: "file", plannedState: inspectPath(file) }]);

    const result = await home.apply(plan);
    expect(result.removed).toEqual([file]);
    expect(result.incomplete).toBe(false);
    expect(result.receipts.at(-1)).toMatchObject({ path: file, step: "finished" });
    expect(existsSync(file)).toBe(false);
  });

  test("refuses an action without an object approval or a durable cursor", async () => {
    const home = testHome();
    const file = join(home.path, "tool");
    writeFileSync(file, "installed");
    const plan = await home.plan(await home.approved(ownedFile(file, "installed"), [file, "remove"]));
    const unapproved: UninstallPlan = {
      ...plan,
      actions: [{ action: "remove", path: file, kind: "file", plannedState: inspectPath(file) }],
    };

    const refusals = [await applyUninstallPlan(plan, { storage: home.storage }), await home.apply(unapproved)];
    for (const result of refusals) {
      expect(result.conflicts).toEqual([file]);
      expect(result.incomplete).toBe(true);
    }
    expect(readFileSync(file, "utf8")).toBe("installed");
  });

  test("refuses to remove a directory that gained a user file after planning", async () => {
    const home = testHome();
    const dir = join(home.path, "d");
    mkdirSync(dir);
    const target = await home.approved(record({ owned: [{ path: dir, kind: "directory" }] }), [dir, "remove"]);

    const plan = await home.plan(target);
    expect(plan.actions).toMatchObject([{ action: "remove", path: dir, kind: "directory" }]);

    // The plan is verified, but the disk changed between planning and applying.
    writeFileSync(join(dir, "user.txt"), "mine");

    const result = await home.apply(plan);
    expect(result.failed).toEqual([dir]);
    expect(result.incomplete).toBe(true);
    expect(readFileSync(join(dir, "user.txt"), "utf8")).toBe("mine");
  });

  test("keeps a changed file by default, even when its current object is approved", async () => {
    const home = testHome();
    const file = join(home.path, "tool");
    writeFileSync(file, "changed");

    const plan = await home.plan(await home.approved(ownedFile(file, "installed"), [file, "remove"]));
    expect(plan.actions).toEqual([{ action: "conflict", path: file, reason: "modified" }]);

    const result = await home.apply(plan);
    expect(result.removed).toEqual([]);
    expect(result.conflicts).toEqual([file]);
    expect(readFileSync(file, "utf8")).toBe("changed");
  });

  test("force removes a file with a known mismatch already present in the plan", async () => {
    const home = testHome();
    const file = join(home.path, "tool");
    writeFileSync(file, "changed");

    const plan = await home.plan(await home.approved(ownedFile(file, "installed"), [file, "remove"]), { force: true });
    const result = await home.apply(plan);
    expect(result.removed).toEqual([file]);
    expect(existsSync(file)).toBe(false);
  });

  test("force does not remove a file changed again after planning", async () => {
    const home = testHome();
    const file = join(home.path, "tool");
    writeFileSync(file, "first mismatch");

    const plan = await home.plan(await home.approved(ownedFile(file, "installed"), [file, "remove"]), { force: true });
    expect(plan.actions).toMatchObject([{ action: "remove", path: file }]);
    writeFileSync(file, "changed after plan");

    const result = await home.apply(plan);
    expect(result.failed).toEqual([file]);
    expect(result.incomplete).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("changed after plan");
  });

  test("keeps a changed symlink by default", async () => {
    const home = testHome();
    const link = join(home.path, "tool-link");
    symlinkSync("changed-target", link);

    const plan = await home.plan(await home.approved(ownedLink(link, "installed-target"), [link, "remove"]));
    expect(plan.actions).toEqual([{ action: "conflict", path: link, reason: "modified" }]);

    const result = await home.apply(plan);
    expect(result.removed).toEqual([]);
    expect(readlinkSync(link)).toBe("changed-target");
  });

  test("force removes a symlink with a known mismatch already present in the plan", async () => {
    const home = testHome();
    const link = join(home.path, "tool-link");
    symlinkSync("changed-target", link);

    const plan = await home.plan(await home.approved(ownedLink(link, "installed-target"), [link, "remove"]), { force: true });
    const result = await home.apply(plan);
    expect(result.removed).toEqual([link]);
    expect(linkExists(link)).toBe(false);
  });

  test("force does not remove a symlink whose target changes after planning", async () => {
    const home = testHome();
    const link = join(home.path, "tool-link");
    symlinkSync("first-mismatch", link);

    const plan = await home.plan(await home.approved(ownedLink(link, "installed-target"), [link, "remove"]), { force: true });
    expect(plan.actions).toMatchObject([{ action: "remove", path: link }]);
    rmSync(link);
    symlinkSync("changed-after-plan", link);

    const result = await home.apply(plan);
    expect(result.failed).toEqual([link]);
    expect(readlinkSync(link)).toBe("changed-after-plan");
  });
});

describe("applyUninstallPlan changes without a before-image", () => {
  test("a mutation blocks completion and is left unchanged", async () => {
    const home = testHome();
    const file = join(home.path, "churn");
    writeFileSync(file, "churn");

    const plan = await home.plan(record({ mutated: [{ path: file, installedHash: sha256("churn") }] }));
    const result = await home.apply(plan);
    expect(result.outcomes).toEqual([{ path: file, outcome: "conflict", reason: "restoration-unavailable" }]);
    expect(result.incomplete).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("churn");
  });

  test("a deletion blocks completion and is not recreated", async () => {
    const home = testHome();
    const file = join(home.path, "gone");

    const plan = await home.plan(record({ deleted: [{ path: file }] }));
    const result = await home.apply(plan);
    expect(result.outcomes).toEqual([{ path: file, outcome: "conflict", reason: "restoration-unavailable" }]);
    expect(result.incomplete).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  test("a detected action from an older plan is still reported without blocking", async () => {
    const home = testHome();
    const file = join(home.path, "churn");
    writeFileSync(file, "churn");
    const plan: UninstallPlan = {
      recordId: "rec-1",
      tool: "mytool",
      actions: [{ action: "detected", path: file, kind: "mutated" }],
      confidence: "observed",
      requiresSudo: false,
      incomplete: false,
    };

    const result = await home.apply(plan);
    expect(result.outcomes).toEqual([{ path: file, outcome: "detected", kind: "mutated" }]);
    expect(result.detected).toEqual([file]);
    expect(result.incomplete).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("churn");
  });
});

describe("applyUninstallPlan restores", () => {
  /** An installed file that replaced `before`, with its restore approved. */
  async function mutation(mode?: number) {
    const home = testHome();
    const file = join(home.path, "rc");
    writeFileSync(file, "installed", { mode: 0o644 });
    const beforeBlob = await home.blob("before");
    const target = await home.approved(
      record({ mutated: [{ path: file, installedHash: sha256("installed"), beforeBlob, ...(mode === undefined ? {} : { mode }) }] }),
      [file, "restore"],
    );
    return { home, file, beforeBlob, target };
  }

  /** A deleted file under an existing parent, with its restore approved. */
  async function deletion(mode?: number) {
    const home = testHome();
    const file = join(home.path, "gone");
    const beforeBlob = await home.blob("original");
    const target = await home.approved(record({ deleted: [{ path: file, beforeBlob, ...(mode === undefined ? {} : { mode }) }] }), [
      file,
      "restore",
    ]);
    return { home, file, target };
  }

  test("restores a mutation's before-image and its recorded permission bits", async () => {
    const { home, file, target } = await mutation(0o640);
    const plan = await home.plan(target);
    expect(plan.actions[0]?.action).toBe("restore");

    const result = await home.apply(plan);
    expect(result.restored).toEqual([file]);
    expect(result.incomplete).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("before");
    expect(statSync(file).mode & 0o7777).toBe(0o640);
  });

  test("falls back to private permissions for a record captured without a mode", async () => {
    const { home, file, target } = await mutation();
    const result = await home.apply(await home.plan(target));

    expect(result.restored).toEqual([file]);
    expect(readFileSync(file, "utf8")).toBe("before");
    expect(statSync(file).mode & 0o7777).toBe(0o600);
  });

  test("restores a recorded deletion by recreating the absent path", async () => {
    const { home, file, target } = await deletion();
    const result = await home.apply(await home.plan(target));

    expect(result.restored).toEqual([file]);
    expect(readFileSync(file, "utf8")).toBe("original");
    expect(statSync(file).mode & 0o7777).toBe(0o600);
  });

  test("restores into an existing parent directory without re-permissioning it", async () => {
    const home = testHome();
    const config = join(home.path, ".config");
    const dir = join(config, "mytool");
    mkdirSync(dir, { recursive: true });
    chmodSync(config, 0o755);
    chmodSync(dir, 0o750);
    const file = join(dir, "gone");
    const beforeBlob = await home.blob("original");
    const target = await home.approved(record({ deleted: [{ path: file, beforeBlob, mode: 0o640 }] }), [file, "restore"]);

    const result = await home.apply(await home.plan(target));
    expect(result.restored).toEqual([file]);
    expect(readFileSync(file, "utf8")).toBe("original");
    expect(statSync(file).mode & 0o7777).toBe(0o640);
    expect(statSync(config).mode & 0o7777).toBe(0o755);
    expect(statSync(dir).mode & 0o7777).toBe(0o750);
  });

  test("never creates a missing parent directory; approval and planning both refuse", async () => {
    const home = testHome();
    const paths = [join(home.path, "nested/a/one"), join(home.path, "nested/a/two")];
    const beforeBlob = await home.blob("original");
    const target = await home.approved(record({ deleted: paths.map((path) => ({ path, beforeBlob, mode: 0o640 })) }));

    const refused = await home.approve(target, paths[0]!, "restore");
    expect(refused.code).toBe(5);
    expect(JSON.parse(refused.stdout).error.code).toBe("approve-protected");

    const plan = await home.plan(target);
    expect(plan.actions).toEqual(paths.map((path) => ({ action: "conflict", path, reason: "protected-root" })));
    const result = await home.apply(plan);
    expect(result.conflicts).toEqual(paths);
    expect(existsSync(join(home.path, "nested"))).toBe(false);
  });

  test("preserves a mutation edited after planning instead of overwriting it", async () => {
    const { home, file, target } = await mutation();
    const plan = await home.plan(target);
    expect(plan.incomplete).toBe(false);
    writeFileSync(file, "user-edit");

    const result = await home.apply(plan);
    expect(result.failed).toEqual([file]);
    expect(result.incomplete).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("user-edit");
  });

  test("rechecks a mutation after loading its before-image", async () => {
    const { home, file, target } = await mutation();
    const plan = await home.plan(target);
    const result = await home.apply(plan, async (id) => {
      writeFileSync(file, "edit during blob read");
      return home.storage.getBlob(id);
    });

    expect(result.failed).toEqual([file]);
    expect(readFileSync(file, "utf8")).toBe("edit during blob read");
  });

  test("a before-image missing at plan or apply time leaves the installed file in place", async () => {
    const { home, file, beforeBlob, target } = await mutation();
    const plan = await home.plan(target);
    expect(plan.incomplete).toBe(false);
    rmSync(join(home.storage.objectsDir, beforeBlob));

    const result = await home.apply(plan);
    expect(result.outcomes).toEqual([
      { path: file, outcome: "failed", reason: "required before-image is missing or corrupt" },
    ]);
    expect((await home.plan(target)).actions).toEqual([{ action: "conflict", path: file, reason: "missing-blob" }]);
    expect(readFileSync(file, "utf8")).toBe("installed");
  });

  test("preserves a deleted path a user recreated after planning", async () => {
    const { home, file, target } = await deletion();
    const plan = await home.plan(target);
    expect(plan.incomplete).toBe(false);
    writeFileSync(file, "recreated");

    const result = await home.apply(plan);
    expect(result.failed).toEqual([file]);
    expect(readFileSync(file, "utf8")).toBe("recreated");
    // The refusal happened before any staging directory was created.
    expect(readdirSync(home.path).filter((name) => name.startsWith(".tret-stage-"))).toEqual([]);
  });
});

describe("partial retries", () => {
  test("keeps only the survivors so a retry never re-verifies what already succeeded", async () => {
    const home = testHome();
    const good = join(home.path, "good");
    const bad = join(home.path, "bad");
    writeFileSync(good, "good");
    writeFileSync(bad, "changed");
    const target = await home.approved(
      record({
        owned: [
          { path: good, kind: "file", installedHash: sha256("good") },
          { path: bad, kind: "file", installedHash: sha256("original") },
        ],
      }),
      [good, "remove"],
      [bad, "remove"],
    );

    const result = await home.apply(await home.plan(target));
    expect(result.removed).toEqual([good]);
    expect(result.conflicts).toEqual([bad]);
    expect(result.incomplete).toBe(true);

    const reduced = reduceRecordForRetry(target, result);
    expect(reduced.owned.map((entry) => entry.path)).toEqual([bad]);

    // The retried plan sees only the survivor: no false conflict for the already-removed file.
    const replan = await home.plan(reduced);
    expect(replan.actions).toEqual([{ action: "conflict", path: bad, reason: "modified" }]);
  });

  test("drops restored mutations and deletions from the retry record", () => {
    const target = record({
      mutated: [{ path: "/h/rc", installedHash: sha256("installed"), beforeBlob: "b1" }],
      deleted: [{ path: "/h/gone", beforeBlob: "b2" }],
    });
    const result = {
      outcomes: [],
      removed: [],
      restored: ["/h/rc", "/h/gone"],
      skipped: [],
      detected: [],
      conflicts: [],
      failed: [],
      incomplete: false,
    };

    const reduced = reduceRecordForRetry(target, result);
    expect(reduced.mutated).toEqual([]);
    expect(reduced.deleted).toEqual([]);
  });
});
