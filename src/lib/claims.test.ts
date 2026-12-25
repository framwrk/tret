import type { ManagedPackage, RecordV3 } from "../types";
import { afterEach, describe, expect, test } from "bun:test";
import { findDelegatedRemovalConflicts, formatDelegatedRemovalConflict, otherClaims, unclaimSharedPath } from "./claims";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { VerifiedUninstallPlanner } from "./uninstall-planner";
import { join } from "node:path";
import { tmpdir } from "node:os";

const HOME = "/home/user";
const globalRoot = join(HOME, ".npm-global", "lib");
const npmPackage: ManagedPackage = { manager: "npm", package: "@acme/tool", globalRoot };
/** The directory `npm uninstall -g --prefix` would clear for `npmPackage`. */
const packageScope = join(globalRoot, "node_modules", "@acme", "tool");

function record(overrides: Partial<RecordV3> = {}): RecordV3 {
  return {
    id: "rec-1",
    name: "mytool",
    source: "install",
    url: "https://example.com/install.sh",
    installedAt: "2026-10-09T00:00:00.000Z",
    executable: join(HOME, ".local", "bin", "mytool"),
    scriptSha256: "a".repeat(64),
    capture: { backend: "macos-heuristic", completeness: "heuristic", segments: [] },
    privilege: "user",
    caseSensitive: true,
    owned: [],
    mutated: [],
    deleted: [],
    ...overrides,
  };
}

describe("findDelegatedRemovalConflicts", () => {
  test("flags another record's owned descendant inside a package-manager scope", () => {
    const claimed = join(packageScope, "dist", "cli.js");
    const removing = record({ id: "rec-acme", name: "acme", managedBy: npmPackage });
    const other = record({ id: "rec-other", name: "other", owned: [{ path: claimed, kind: "file" }] });

    expect(findDelegatedRemovalConflicts([packageScope], [removing, other], removing, HOME)).toEqual([
      { scope: packageScope, path: claimed, recordName: "other" },
    ]);
  });

  test("flags another record's executable claim inside the scope", () => {
    const shim = join(packageScope, "bin", "acme");
    const removing = record({ id: "rec-acme", name: "acme", managedBy: npmPackage });
    const other = record({ id: "rec-other", name: "other", executable: shim });

    expect(findDelegatedRemovalConflicts([packageScope], [removing, other], removing, HOME)).toEqual([
      { scope: packageScope, path: shim, recordName: "other" },
    ]);
  });

  test("flags another managed package whose scope contains this scope", () => {
    const removing = record({ id: "rec-tool", name: "tool", managedBy: npmPackage });
    const parentPackage: ManagedPackage = { manager: "npm", package: "@acme", globalRoot };
    const parentScope = join(globalRoot, "node_modules", "@acme");
    const other = record({ id: "rec-parent", name: "parent", managedBy: parentPackage });

    expect(findDelegatedRemovalConflicts([packageScope], [removing, other], removing, HOME)).toEqual([
      { scope: packageScope, path: parentScope, recordName: "parent" },
    ]);
  });

  test("treats another record's managed-install root as recursive, so an ancestor overlaps", () => {
    const root = join(HOME, ".pi", "agent", "install");
    const removing = record({
      id: "rec-pi",
      name: "pi",
      managedInstall: { kind: "pi", layout: "releases-v1", root },
    });
    const other = record({
      id: "rec-other",
      name: "other",
      managedInstall: { kind: "other", layout: "releases-v1", root: join(HOME, ".pi") },
    });

    expect(findDelegatedRemovalConflicts([root], [removing, other], removing, HOME)).toEqual([
      { scope: root, path: join(HOME, ".pi"), recordName: "other" },
    ]);
  });

  test("ignores a sibling package under the same global root", () => {
    const removing = record({ id: "rec-acme", name: "acme", managedBy: npmPackage });
    const sibling = join(globalRoot, "node_modules", "@acme", "other", "index.js");
    const other = record({ id: "rec-other", name: "other", owned: [{ path: sibling, kind: "file" }] });

    expect(findDelegatedRemovalConflicts([packageScope], [removing, other], removing, HOME)).toEqual([]);
  });

  test("ignores an unrelated record", () => {
    const removing = record({ id: "rec-acme", name: "acme", managedBy: npmPackage });
    const other = record({
      id: "rec-other",
      name: "other",
      owned: [{ path: join(HOME, ".config", "other"), kind: "file" }],
    });

    expect(findDelegatedRemovalConflicts([packageScope], [removing, other], removing, HOME)).toEqual([]);
  });

  test("skips claims made by the record being removed", () => {
    const removing = record({
      id: "rec-acme",
      name: "acme",
      managedBy: npmPackage,
      owned: [{ path: join(packageScope, "dist", "cli.js"), kind: "file" }],
    });

    expect(findDelegatedRemovalConflicts([packageScope], [removing], removing, HOME)).toEqual([]);
  });

  test("reports only the first conflicting record for each scope", () => {
    const removing = record({ id: "rec-acme", name: "acme", managedBy: npmPackage });
    const first = record({ id: "rec-a", name: "first", owned: [{ path: join(packageScope, "a"), kind: "file" }] });
    const second = record({ id: "rec-b", name: "second", owned: [{ path: join(packageScope, "b"), kind: "file" }] });

    expect(findDelegatedRemovalConflicts([packageScope], [removing, first, second], removing, HOME)).toEqual([
      { scope: packageScope, path: join(packageScope, "a"), recordName: "first" },
    ]);
  });

  test("folds case for a delegated scope only when a record's filesystem is case-insensitive (D10)", () => {
    const scope = join(globalRoot, "node_modules", "@ACME", "tool");
    const claimed = join(packageScope, "dist", "cli.js");
    const removing = record({ id: "rec-acme", name: "acme", managedBy: npmPackage });
    const other = record({ id: "rec-other", name: "other", owned: [{ path: claimed, kind: "file" }] });

    // Both records are case-sensitive: `@ACME` and `@acme` are different trees.
    expect(findDelegatedRemovalConflicts([scope], [removing, other], removing, HOME)).toEqual([]);

    // The other record's filesystem was case-insensitive, so its claim is inside the scope.
    expect(findDelegatedRemovalConflicts([scope], [removing, { ...other, caseSensitive: false }], removing, HOME)).toEqual([
      { scope, path: claimed, recordName: "other" },
    ]);

    // The record being removed recorded a case-insensitive filesystem, so it must fold too.
    const removingInsensitive = { ...removing, caseSensitive: false };
    expect(findDelegatedRemovalConflicts([scope], [removingInsensitive, other], removingInsensitive, HOME)).toEqual([
      { scope, path: claimed, recordName: "other" },
    ]);
  });

  test("does not treat a partial record's empty executable as a claim", () => {
    // `resolve("")` is the working directory, so a bare empty path would spuriously match this scope.
    const removing = record({ id: "rec-acme", name: "acme", managedBy: npmPackage });
    const partial = record({ id: "rec-partial", name: "partial", executable: "" });

    expect(findDelegatedRemovalConflicts([process.cwd()], [removing, partial], removing, HOME)).toEqual([]);
  });

  test("unclaiming an owned overlap cannot hide an executable claim from the delegated guard", () => {
    const claimed = join(packageScope, "dist", "cli.js");
    const shim = join(packageScope, "bin", "acme");
    const removing = record({
      id: "rec-acme",
      name: "acme",
      managedBy: npmPackage,
      owned: [{ path: claimed, kind: "file" }],
    });
    const other = record({
      id: "rec-other",
      name: "other",
      executable: shim,
      owned: [{ path: claimed, kind: "file" }],
    });

    const resolved = unclaimSharedPath(other, claimed, [removing, other]);
    if (!resolved.ok) throw new Error("expected the shared claim to be resolved");
    expect(resolved.record.owned).toEqual([]);

    // `unclaim` edits only owned/mutated/deleted entries; the executable remains a claim, so the
    // delegated removal is still blocked even though the shared file conflict is resolved.
    expect(findDelegatedRemovalConflicts([packageScope], [removing, resolved.record], removing, HOME)).toEqual([
      { scope: packageScope, path: shim, recordName: "other" },
    ]);
  });
});

describe("formatDelegatedRemovalConflict", () => {
  test("names the scope, the overlapping path, and the claiming record", () => {
    const path = join(packageScope, "cli.js");
    expect(formatDelegatedRemovalConflict({ scope: packageScope, path, recordName: "other" })).toBe(
      `conflict: delegated removal of ${packageScope} overlaps ${path}, claimed by other`,
    );
  });
});

const scratch: string[] = [];
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function makeScratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "tret-claims-"));
  scratch.push(directory);
  return directory;
}

describe("otherClaims", () => {
  const self = record({ id: "self", name: "self" });
  const file = (path: string) => ({ path, kind: "file" as const });
  /** Every claim on `path` by `others`, as record name, claiming path and reason. */
  const on = (path: string, others: RecordV3[], from = self) =>
    otherClaims([from, ...others], from, HOME).on(path).map((claim) => [claim.record.name, claim.path, claim.reason]);

  test("names the record, its path and why for every kind of recorded claim", () => {
    const root = join(HOME, "other-root");
    const b = (overrides: Partial<RecordV3>) => record({ id: "b", name: "b", executable: "", ...overrides });
    const path = join(HOME, "x");

    expect(on(path, [b({ owned: [file(path)] })])).toEqual([["b", path, "same-path"]]);
    expect(on(path, [b({ mutated: [{ path }] })])).toEqual([["b", path, "same-path"]]);
    expect(on(path, [b({ deleted: [{ path }] })])).toEqual([["b", path, "same-path"]]);
    expect(on(path, [b({ executable: path })])).toEqual([["b", path, "same-path"]]);
    expect(on(path, [b({ owned: [file(join(path, "deep", "file"))] })])).toEqual([["b", join(path, "deep", "file"), "contains-claim"]]);

    const managed = b({ managedInstall: { kind: "pi", layout: "releases-v1", root } });
    expect(on(join(root, "releases", "1", "file"), [managed])).toEqual([["b", root, "managed-scope"]]);
    expect(on(HOME, [managed])).toEqual([["b", root, "contains-claim"]]);
    expect(on(join(packageScope, "dist", "cli.js"), [b({ managedBy: npmPackage })])).toEqual([["b", packageScope, "managed-scope"]]);
  });

  test("ignores this record, siblings, name prefixes and paths below another record's plain entry", () => {
    const directory = join(HOME, "dir");
    const b = record({ id: "b", name: "b", owned: [{ path: directory, kind: "directory" }] });
    expect(on(join(directory, "child"), [b])).toEqual([]);
    expect(on(`${directory}-two`, [b])).toEqual([]);
    expect(on(self.executable, [])).toEqual([]);
    expect(otherClaims([self, b], self, HOME).has(join(directory, "child"))).toBe(false);
    expect(otherClaims([self, b], self, HOME).has(directory)).toBe(true);
  });

  test("lists each claiming record once, in record order, with its most specific reason", () => {
    const path = join(HOME, "dir");
    const b = record({ id: "b", name: "b", executable: join(path, "bin"), owned: [file(join(path, "a")), { path, kind: "directory" }] });
    const c = record({ id: "c", name: "c", caseSensitive: false, owned: [file(join(HOME, "DIR", "c"))] });
    const d = record({ id: "d", name: "d", owned: [{ path, kind: "directory" }] });
    expect(on(path, [c, b, d])).toEqual([
      ["c", join(HOME, "DIR", "c"), "contains-claim"],
      ["b", path, "same-path"],
      ["d", path, "same-path"],
    ]);
  });

  test("folds case for exactly the pairs where either filesystem is case-insensitive", () => {
    const root = join(HOME, "Root");
    const managed = (caseSensitive: boolean) =>
      record({ id: "b", name: "b", caseSensitive, managedInstall: { kind: "pi", layout: "releases-v1", root } });
    const sensitive = record({ id: "c", name: "c", owned: [file(join(HOME, "root", "File"))] });
    const path = join(HOME, "root", "file");
    expect(on(path, [managed(true), sensitive])).toEqual([]);
    expect(on(path, [managed(false), sensitive])).toEqual([["b", root, "managed-scope"]]);
    expect(on(path, [managed(true), sensitive], { ...self, caseSensitive: false })).toHaveLength(2);
  });

  test("disk state adds claims through aliases and hard links, never removes a recorded one", () => {
    const home = makeScratch();
    const real = join(home, "real");
    const alias = join(home, "alias");
    mkdirSync(real);
    symlinkSync(real, alias);
    writeFileSync(join(real, "file"), "bytes");
    linkSync(join(real, "file"), join(home, "hard-link"));
    const b = record({ id: "b", name: "b", owned: [file(join(real, "file")), file(join(home, "missing", "gone"))] });
    const managed = record({ id: "c", name: "c", managedInstall: { kind: "pi", layout: "releases-v1", root: alias } });
    const claims = otherClaims([b, managed], self, home);

    expect(claims.on(join(alias, "file")).map((claim) => [claim.record.id, claim.reason])).toEqual([["b", "same-path"], ["c", "managed-scope"]]);
    expect(claims.on(join(home, "hard-link")).map((claim) => [claim.record.id, claim.reason])).toEqual([["b", "same-object"]]);
    expect(claims.has(join(real, "new"))).toBe(true);
    expect(claims.has(join(home, "missing", "gone"))).toBe(true);
    expect(claims.has(join(home, "unrelated"))).toBe(false);
  });

  test("keeps its answer for a path when the disk changes, so callers sharing it agree", () => {
    const home = makeScratch();
    writeFileSync(join(home, "a"), "bytes");
    const claims = otherClaims([record({ id: "b", owned: [file(join(home, "a"))] })], self, home);
    expect(claims.has(join(home, "b"))).toBe(false);
    linkSync(join(home, "a"), join(home, "b"));
    expect(claims.has(join(home, "b"))).toBe(false);
    expect(claims.has(join(home, "a"))).toBe(true);
  });
});

test("every shared-owner conflict the planner reports is one unclaim resolves", async () => {
  const home = makeScratch();
  const root = join(home, "other-root");
  mkdirSync(join(root, "releases"), { recursive: true });
  mkdirSync(join(home, "holder"));
  const paths = {
    payload: join(root, "releases", "file"),
    hardLink: join(home, "hard-link"),
    executable: join(home, "tool"),
    exact: join(home, "exact"),
  };
  for (const path of Object.values(paths)) if (path !== paths.hardLink) writeFileSync(path, "bytes");
  linkSync(paths.exact, paths.hardLink);
  const holder = join(home, "holder");
  const other = record({
    id: "other",
    name: "other",
    executable: paths.executable,
    managedInstall: { kind: "pi", layout: "releases-v1", root },
    owned: [{ path: paths.exact, kind: "file" }, { path: join(holder, "inside"), kind: "file" }],
  });
  let selected = record({
    id: "selected",
    name: "selected",
    owned: [...Object.values(paths).map((path) => ({ path, kind: "file" as const })), { path: holder, kind: "directory" }],
  });
  const shared = async () => {
    const plan = await new VerifiedUninstallPlanner().plan(selected, { otherRecords: [selected, other], home });
    return plan.actions.flatMap((action) => (action.action === "conflict" && action.reason === "shared-owner" ? [action.path] : []));
  };

  const conflicts = await shared();
  expect(conflicts.sort()).toEqual([...Object.values(paths), holder].sort());
  for (const path of conflicts) {
    const before = selected.owned;
    const result = unclaimSharedPath(selected, path, [selected, other], home);
    if (!result.ok) throw new Error(`${path}: ${result.reason}`);
    expect(result.remaining.map((claim) => claim.record.id)).toEqual(["other"]);
    expect(result.record.owned).toEqual(before.filter((entry) => entry.path !== path));
    selected = result.record;
  }
  expect(await shared()).toEqual([]);
});
