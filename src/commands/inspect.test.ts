import { EXIT_AMBIGUOUS, EXIT_NOT_FOUND, EXIT_USAGE } from "../constants";
import type { InspectAction, InspectReport } from "./inspect";
import type { UninstallPlan, UninstallPlanner, UninstallVerification } from "../lib/uninstall-planner";
import { afterEach, describe, expect, test } from "bun:test";
import { buildInspectReport, formatInspect } from "./inspect";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { RecordV3 } from "../types";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Cover for `tret inspect` (plan 03 item 1). Two layers: the pure report/formatting logic against
// injected disk state, and the command itself through the CLI so its exit codes, JSON document, and
// read-only promise are checked end to end. The read-only promise is asserted literally: the
// records file and the tracked files are byte-identical after a run.

const BUN = process.execPath;
const TRET = join(import.meta.dir, "..", "..", "index.ts");

const homes: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tret-inspect-cli-"));
  homes.push(dir);
  return dir;
}

afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true });
});

async function runCliResult(args: string[], home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([BUN, TRET, ...args], {
    env: { ...process.env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function writeRecords(home: string, records: RecordV3[]): void {
  mkdirSync(join(home, ".tret"), { recursive: true });
  writeFileSync(join(home, ".tret", "records.json"), JSON.stringify({ version: 3, records }, null, 2));
}

function readRecordsRaw(home: string): string {
  return readFileSync(join(home, ".tret", "records.json"), "utf8");
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

const h = (char: string): string => char.repeat(64);

function record(overrides: Partial<RecordV3> = {}): RecordV3 {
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
    caseSensitive: true,
    owned: [],
    mutated: [],
    deleted: [],
    ...overrides,
  };
}

/** A verification map keyed by path; anything unlisted is absent, as on a real disk. */
function states(map: Record<string, UninstallVerification>): (path: string) => UninstallVerification {
  return (path) => map[path] ?? { exists: false };
}

/** A planner that returns a fixed plan, for pinning the report's action mapping. */
function fixedPlanner(plan: UninstallPlan, seen: { record?: RecordV3; delegatedRoots?: string[] } = {}): UninstallPlanner {
  return {
    async plan(target, context) {
      seen.record = target;
      seen.delegatedRoots = context?.delegatedRoots;
      return plan;
    },
  };
}

function plan(overrides: Partial<UninstallPlan> = {}): UninstallPlan {
  return {
    recordId: "rec-1",
    tool: "mytool",
    actions: [],
    confidence: "observed",
    requiresSudo: false,
    incomplete: false,
    ...overrides,
  };
}

describe("buildInspectReport", () => {
  test("reports the record's identity, capture evidence, and derived confidence", async () => {
    const target = record();
    const report = await buildInspectReport(target, [target], {
      inspect: states({}),
      home: "/home/test",
      executableExists: () => true,
    });

    expect(report).toMatchObject({
      id: "rec-1",
      name: "mytool",
      source: "install",
      url: "https://example.com/install.sh",
      installedAt: "2026-10-09T00:00:00.000Z",
      executable: "/home/.local/bin/mytool",
      state: "installed",
      privilege: "user",
      caseSensitive: true,
      capture: {
        backend: "macos-heuristic",
        completeness: "heuristic",
        confidence: "observed",
        segments: [{ kind: "install", startedAt: "2026-10-09T00:00:00.000Z" }],
      },
    });
  });

  test("window completeness never supplies per-object ownership proof", async () => {
    for (const [completeness, confidence] of [
      ["complete", "observed"],
      ["partial", "observed"],
      ["heuristic", "observed"],
    ] as const) {
      const target = record({ capture: { backend: "linux-strace", completeness, segments: [] } });
      const report = await buildInspectReport(target, [target], {
        inspect: states({}),
        home: "/home/test",
        executableExists: () => true,
      });
      expect(report.capture.completeness).toBe(completeness);
      expect(report.capture.confidence).toBe(confidence);
    }
  });

  test("an absent executable makes the record partial, and a record with none is always partial", async () => {
    const present = record();
    expect(
      (await buildInspectReport(present, [present], { inspect: states({}), home: "/home/test", executableExists: () => true }))
        .state,
    ).toBe("installed");
    expect(
      (await buildInspectReport(present, [present], { inspect: states({}), home: "/home/test", executableExists: () => false }))
        .state,
    ).toBe("partial");

    const unattached = record({ executable: "" });
    expect(
      (
        await buildInspectReport(unattached, [unattached], {
          inspect: states({}),
          home: "/home/test",
          executableExists: () => true,
        })
      ).state,
    ).toBe("partial");
  });

  test("owned entries compare the installed fingerprint with what is on disk", async () => {
    const target = record({
      owned: [
        { path: "/h/matches", kind: "file", installedHash: h("a") },
        { path: "/h/changed", kind: "file", installedHash: h("b") },
        { path: "/h/no-hash", kind: "directory" },
        { path: "/h/absent", kind: "file", installedHash: h("c") },
      ],
    });
    const report = await buildInspectReport(target, [target], {
      inspect: states({
        "/h/matches": { exists: true, kind: "file", hash: h("a") },
        "/h/changed": { exists: true, kind: "file", hash: h("d") },
        "/h/no-hash": { exists: true, kind: "directory" },
      }),
      home: "/home/test",
      executableExists: () => true,
    });

    expect(report.owned).toEqual([
      { path: "/h/matches", kind: "file", exists: true, matchesInstalled: true },
      { path: "/h/changed", kind: "file", exists: true, matchesInstalled: false },
      // No recorded fingerprint: nothing to compare, so the key is absent rather than a guess.
      { path: "/h/no-hash", kind: "directory", exists: true },
      { path: "/h/absent", kind: "file", exists: false },
    ]);
  });

  test("mutated and deleted entries report restorability and whether they changed since install", async () => {
    const target = record({
      mutated: [
        { path: "/h/m-unchanged", beforeBlob: h("1"), installedHash: h("m") },
        { path: "/h/m-diverged", beforeBlob: h("2"), installedHash: h("m") },
        { path: "/h/m-gone", installedHash: h("m") },
        { path: "/h/m-no-hash" },
      ],
      deleted: [{ path: "/h/d-still-gone", beforeBlob: h("3") }, { path: "/h/d-recreated" }],
    });
    const report = await buildInspectReport(target, [target], {
      inspect: states({
        "/h/m-unchanged": { exists: true, kind: "file", hash: h("m") },
        "/h/m-diverged": { exists: true, kind: "file", hash: h("z") },
        "/h/m-no-hash": { exists: true, kind: "file", hash: h("y") },
        "/h/d-recreated": { exists: true, kind: "file", hash: h("r") },
      }),
      home: "/home/test",
      executableExists: () => true,
    });

    expect(report.mutated).toEqual([
      { path: "/h/m-unchanged", exists: true, restorable: false, changedSinceInstall: false },
      { path: "/h/m-diverged", exists: true, restorable: false, changedSinceInstall: true },
      { path: "/h/m-gone", exists: false, restorable: false, changedSinceInstall: true },
      // Present with no recorded installed hash and no before-image: nothing proves a change.
      { path: "/h/m-no-hash", exists: true, restorable: false, changedSinceInstall: false },
    ]);
    expect(report.deleted).toEqual([
      { path: "/h/d-still-gone", exists: false, restorable: false, changedSinceInstall: false },
      // A path recorded as deleted that exists again was recreated after the install.
      { path: "/h/d-recreated", exists: true, restorable: false, changedSinceInstall: true },
    ]);
  });

  test("maps every planner action into the report's JSON-safe shape", async () => {
    const planner = fixedPlanner(
      plan({
        requiresSudo: true,
        incomplete: true,
        actions: [
          { action: "remove", path: "/p/remove", kind: "file", plannedState: { exists: true, hash: h("a") } },
          {
            action: "restore",
            path: "/p/restore",
            kind: "file",
            beforeBlob: h("b"),
            mode: 0o600,
            plannedState: { exists: true, hash: h("c") },
          },
          { action: "skip", path: "/p/skip", reason: "absent" },
          { action: "detected", path: "/p/detected", kind: "mutated" },
          { action: "conflict", path: "/p/conflict", reason: "modified" },
        ],
      }),
    );
    const target = record();
    const report = await buildInspectReport(target, [target], {
      planner,
      inspect: states({}),
      home: "/home/test",
      executableExists: () => true,
    });

    // `plannedState`, `beforeBlob`, and `mode` are plan-time guards, not report data.
    expect(report.actions).toEqual([
      { path: "/p/remove", action: "remove", kind: "file" },
      { path: "/p/restore", action: "restore", kind: "file" },
      { path: "/p/skip", action: "skip", reason: "absent" },
      { path: "/p/detected", action: "detected", kind: "mutated" },
      { path: "/p/conflict", action: "conflict", reason: "modified" },
    ]);
    expect(report.requiresSudo).toBe(true);
    expect(report.incomplete).toBe(true);
    expect(report.counts).toEqual({ owned: 0, mutated: 0, deleted: 0, removable: 1, restorable: 1 });
  });

  test("never tells the planner that a blocked managed root will disappear", async () => {
    const seen: { delegatedRoots?: string[] } = {};
    const target = record({
      managedInstall: { kind: "pi-managed-install", layout: "releases-v1", root: "/home/test/.pi/install" },
    });
    await buildInspectReport(target, [target], {
      planner: fixedPlanner(plan(), seen),
      inspect: states({}),
      home: "/home/test",
      executableExists: () => true,
    });
    expect(seen.delegatedRoots).toBeUndefined();
  });

  test("managed payloads keep their ancestors non-empty in the JSON plan", async () => {
    const home = makeHome();
    const pi = join(home, ".pi");
    const agent = join(pi, "agent");
    const bin = join(agent, "bin");
    const root = join(agent, "install");
    const launcher = join(bin, "pi");
    mkdirSync(bin, { recursive: true });
    mkdirSync(root);
    writeFileSync(join(root, "user-data.txt"), "untracked payload");
    writeFileSync(launcher, "launcher bytes");
    const target = record({
      executable: launcher,
      owned: [
        { path: launcher, kind: "file", installedHash: sha256("launcher bytes") },
        ...[bin, agent, pi].map((path) => ({ path, kind: "directory" as const })),
      ],
      managedInstall: { kind: "pi-managed-install", layout: "releases-v1", root },
    });
    writeRecords(home, [target]);
    const original = readRecordsRaw(home);
    const result = await runCliResult(["inspect", target.name, "--json"], home);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout).tool as InspectReport;
    for (const path of [agent, pi]) {
      expect(report.actions).toContainEqual({ path, action: "conflict", reason: "not-empty" });
      expect(report.actions.some((action) => action.path === path && action.action === "remove")).toBe(false);
    }
    expect(report.counts.removable).toBe(0);
    expect(report.incomplete).toBe(true);
    expect(report.delegated.blocked).toHaveLength(1);
    expect(readFileSync(join(root, "user-data.txt"), "utf8")).toBe("untracked payload");
    expect(readRecordsRaw(home)).toBe(original);
  });

  test("a managed package's shared global state is left out of the owned paths", async () => {
    const shim = "/home/test/.bun/bin/acmetool";
    const shared = "/home/test/.bun/install/global/node_modules/@acme/tool/cli.js";
    const target = record({
      name: "acmetool",
      executable: shim,
      owned: [
        { path: shim, kind: "symlink", linkTarget: "../install/global/node_modules/@acme/tool/cli.js" },
        { path: shared, kind: "file", installedHash: h("a") },
      ],
      managedBy: { manager: "bun", package: "@acme/tool" },
    });
    const report = await buildInspectReport(target, [target], {
      inspect: states({
        [shim]: { exists: true, kind: "symlink", linkTarget: "../install/global/node_modules/@acme/tool/cli.js" },
      }),
      home: "/home/test",
      executableExists: () => true,
    });

    expect(report.owned.map((entry) => entry.path)).toEqual([shim]);
    expect(report.delegated.managedBy).toEqual({ manager: "bun", package: "@acme/tool" });
    expect(report.owned.some((entry) => entry.path === shared)).toBe(false);
  });

  test("reports a managed install's layout and root", async () => {
    const target = record({
      managedInstall: { kind: "pi-managed-install", layout: "releases-v1", root: "/home/test/.pi/install" },
    });
    const report = await buildInspectReport(target, [target], {
      inspect: states({}),
      home: "/home/test",
      executableExists: () => true,
    });
    expect(report.delegated.managedInstall).toEqual({
      kind: "pi-managed-install",
      layout: "releases-v1",
      root: "/home/test/.pi/install",
    });
  });

  test("surfaces a delegated removal that overlaps another record's claim", async () => {
    const target = record({
      name: "acmetool",
      executable: "/home/test/.bun/bin/acmetool",
      managedBy: { manager: "bun", package: "@acme/tool" },
    });
    const other = record({
      id: "rec-other",
      name: "other-tool",
      executable: "/home/test/bin/other",
      owned: [
        {
          path: "/home/test/.bun/install/global/node_modules/@acme/tool/nested/owned.txt",
          kind: "file",
          installedHash: h("o"),
        },
      ],
    });
    const report = await buildInspectReport(target, [target, other], {
      inspect: states({}),
      home: "/home/test",
      executableExists: () => true,
    });

    const scope = "/home/test/.bun/install/global/node_modules/@acme/tool";
    expect(report.delegated.conflicts).toEqual([
      `conflict: delegated removal of ${scope} overlaps ${scope}/nested/owned.txt, claimed by other-tool`,
    ]);
  });

  test("does not collapse a recorded directory that the inspection observed as another kind", async () => {
    const container = "/home/test/.pi/runtime";
    const known = `${container}/known`;
    const other = `${container}/other`;
    const target = record({
      name: "pi",
      owned: [
        { path: container, kind: "directory" },
        { path: known, kind: "file", installedHash: h("a") },
        { path: other, kind: "file", installedHash: h("b") },
      ],
      evidence: [
        {
          id: "evidence-known",
          path: known,
          section: "owned",
          origin: "trace",
          attribution: "observed",
          beforeImage: "unavailable",
          authority: "none",
        },
        {
          id: "evidence-other",
          path: other,
          section: "owned",
          origin: "trace",
          attribution: "observed",
          beforeImage: "unavailable",
          authority: "none",
        },
      ],
    });
    const report = await buildInspectReport(target, [target], {
      planner: fixedPlanner(plan()),
      inspect: states({
        [container]: { exists: true, kind: "symlink" },
        [known]: { exists: true, kind: "file", hash: h("a") },
        [other]: { exists: true, kind: "file", hash: h("b") },
      }),
      home: "/home/test",
      executableExists: () => true,
    });

    // The runtime container is excluded from cleanup, so the planner reports no conflict for it.
    expect(report.actions.some((action) => action.path === container)).toBe(false);
    expect(report.retained).toContainEqual({ path: container, reason: "runtime-container" });

    const lines = formatInspect(report);
    const section = lines.slice(lines.indexOf("owned paths"), lines.indexOf("what uninstall would do"));
    expect(section).toEqual([
      "owned paths",
      `\t${container} (directory, present, no fingerprint to compare); on disk: symlink`,
      `\t${known} (file, present, fingerprint matches)`,
      `\t${other} (file, present, fingerprint matches)`,
    ]);

    // The observed kind stays out of the JSON shape.
    expect(report.owned).toEqual([
      { path: container, kind: "directory", exists: true },
      { path: known, kind: "file", exists: true, matchesInstalled: true },
      { path: other, kind: "file", exists: true, matchesInstalled: true },
    ]);
  });

  test("does not collapse a recorded directory whose present type cannot be verified", async () => {
    const container = "/home/test/.pi/runtime";
    const known = `${container}/known`;
    const other = `${container}/other`;
    const target = record({
      name: "pi",
      owned: [
        { path: container, kind: "directory" },
        { path: known, kind: "file", installedHash: h("a") },
        { path: other, kind: "file", installedHash: h("b") },
      ],
      evidence: [
        {
          id: "evidence-known",
          path: known,
          section: "owned",
          origin: "trace",
          attribution: "observed",
          beforeImage: "unavailable",
          authority: "none",
        },
        {
          id: "evidence-other",
          path: other,
          section: "owned",
          origin: "trace",
          attribution: "observed",
          beforeImage: "unavailable",
          authority: "none",
        },
      ],
    });
    const report = await buildInspectReport(target, [target], {
      planner: fixedPlanner(plan()),
      inspect: states({
        // A FIFO or another unsupported node type: present, but no verifiable kind.
        [container]: { exists: true },
        [known]: { exists: true, kind: "file", hash: h("a") },
        [other]: { exists: true, kind: "file", hash: h("b") },
      }),
      home: "/home/test",
      executableExists: () => true,
    });

    expect(report.actions.some((action) => action.path === container)).toBe(false);

    const lines = formatInspect(report);
    const section = lines.slice(lines.indexOf("owned paths"), lines.indexOf("what uninstall would do"));
    expect(section).toEqual([
      "owned paths",
      `\t${container} (directory, present, no fingerprint to compare); on disk: unknown`,
      `\t${known} (file, present, fingerprint matches)`,
      `\t${other} (file, present, fingerprint matches)`,
    ]);

    // The observed kind stays out of the JSON shape.
    expect(report.owned).toEqual([
      { path: container, kind: "directory", exists: true },
      { path: known, kind: "file", exists: true, matchesInstalled: true },
      { path: other, kind: "file", exists: true, matchesInstalled: true },
    ]);
  });

  test("shows the observed kind on standalone rows when the parent stays flat", async () => {
    const parent = "/home/test/.pi";
    const healthy = `${parent}/healthy`;
    const changed = `${parent}/agent`;
    const nested = `${changed}/one`;
    const target = record({
      name: "pi",
      owned: [
        { path: parent, kind: "directory" },
        { path: healthy, kind: "file", installedHash: h("a") },
        { path: changed, kind: "directory" },
        { path: nested, kind: "file", installedHash: h("c") },
      ],
    });
    const report = await buildInspectReport(target, [target], {
      planner: fixedPlanner(plan()),
      inspect: states({
        [parent]: { exists: true, kind: "directory" },
        [healthy]: { exists: true, kind: "file", hash: h("a") },
        [changed]: { exists: true, kind: "symlink" },
        [nested]: { exists: true, kind: "file", hash: h("c") },
      }),
      home: "/home/test",
      executableExists: () => true,
    });

    const lines = formatInspect(report);
    const section = lines.slice(lines.indexOf("owned paths"), lines.indexOf("what uninstall would do"));
    expect(section).toEqual([
      "owned paths",
      `\t${parent} (directory, present, no fingerprint to compare)`,
      `\t${healthy} (file, present, fingerprint matches)`,
      `\t${changed} (directory, present, no fingerprint to compare); on disk: symlink`,
      `\t${nested} (file, present, fingerprint matches)`,
    ]);
    expect(section.some((line) => line.includes("collapsed under"))).toBe(false);

    // `--all` keeps its previous flat format, with no observed-kind suffix.
    expect(formatInspect(report, { all: true }).join("\n")).not.toContain("on disk:");
    expect(report.owned).toEqual([
      { path: parent, kind: "directory", exists: true },
      { path: healthy, kind: "file", exists: true, matchesInstalled: true },
      { path: changed, kind: "directory", exists: true },
      { path: nested, kind: "file", exists: true, matchesInstalled: true },
    ]);
  });

  test("lists a changed-kind child's descendants and shows the kind found on disk", async () => {
    const parent = "/home/test/.pi";
    const healthyOne = `${parent}/healthy-one`;
    const healthyTwo = `${parent}/healthy-two`;
    const changed = `${parent}/agent`;
    const nestedOne = `${changed}/one`;
    const nestedTwo = `${changed}/two`;
    const target = record({
      name: "pi",
      owned: [
        { path: parent, kind: "directory" },
        { path: healthyOne, kind: "file", installedHash: h("a") },
        { path: healthyTwo, kind: "file", installedHash: h("b") },
        { path: changed, kind: "directory" },
        { path: nestedOne, kind: "file", installedHash: h("c") },
        { path: nestedTwo, kind: "file", installedHash: h("d") },
      ],
    });
    const report = await buildInspectReport(target, [target], {
      planner: fixedPlanner(plan()),
      inspect: states({
        [parent]: { exists: true, kind: "directory" },
        [healthyOne]: { exists: true, kind: "file", hash: h("a") },
        [healthyTwo]: { exists: true, kind: "file", hash: h("b") },
        [changed]: { exists: true, kind: "symlink" },
        [nestedOne]: { exists: true, kind: "file", hash: h("c") },
        [nestedTwo]: { exists: true, kind: "file", hash: h("d") },
      }),
      home: "/home/test",
      executableExists: () => true,
    });

    const lines = formatInspect(report);
    const section = lines.slice(lines.indexOf("owned paths"), lines.indexOf("what uninstall would do"));
    expect(section).toEqual([
      "owned paths",
      `\t${parent} (directory, present; 3 owned paths inside: 2 files, 1 directory; 2 fingerprints match; 2 more listed under changed paths)`,
      `\t\t${changed} (directory, present, no fingerprint to compare); on disk: symlink`,
      `\t\t${nestedOne} (file, present, fingerprint matches)`,
      `\t\t${nestedTwo} (file, present, fingerprint matches)`,
      "\t2 paths collapsed under 1 directory; uninstall still verifies each path; add --all to list them",
    ]);

    // The observed kind and nested attention stay out of the JSON shape.
    expect(report.owned).toEqual([
      { path: parent, kind: "directory", exists: true },
      { path: healthyOne, kind: "file", exists: true, matchesInstalled: true },
      { path: healthyTwo, kind: "file", exists: true, matchesInstalled: true },
      { path: changed, kind: "directory", exists: true },
      { path: nestedOne, kind: "file", exists: true, matchesInstalled: true },
      { path: nestedTwo, kind: "file", exists: true, matchesInstalled: true },
    ]);
  });

  test("does not modify the record or the records list it is given", async () => {
    const target = record({
      owned: [{ path: "/h/owned", kind: "file", installedHash: h("a") }],
      mutated: [{ path: "/h/mutated", beforeBlob: h("b"), installedHash: h("c") }],
      deleted: [{ path: "/h/deleted" }],
    });
    const records = [target];
    const before = JSON.parse(JSON.stringify({ record: target, records })) as unknown;

    await buildInspectReport(target, records, {
      inspect: states({ "/h/owned": { exists: true, kind: "file", hash: h("a") } }),
      home: "/home/test",
      executableExists: () => true,
    });

    expect(JSON.parse(JSON.stringify({ record: target, records }))).toEqual(before);
  });
});

/** A complete report for formatting tests; overrides replace whole nested values. */
function sampleReport(overrides: Partial<InspectReport> = {}): InspectReport {
  return {
    id: "rec-1",
    name: "mytool",
    source: "install",
    url: "https://example.com/install.sh",
    installedAt: "2026-10-09T00:00:00.000Z",
    executable: "/home/.local/bin/mytool",
    state: "installed",
    privilege: "user",
    caseSensitive: true,
    capture: {
      backend: "macos-heuristic",
      completeness: "heuristic",
      confidence: "observed",
      segments: [{ kind: "install", startedAt: "2026-10-09T00:00:00.000Z" }],
    },
    owned: [{ path: "/home/.local/bin/mytool", kind: "file", exists: true, matchesInstalled: true }],
    mutated: [],
    deleted: [],
    actions: [{ path: "/home/.local/bin/mytool", action: "remove", kind: "file" }],
    coverageGaps: [],
    evidence: undefined,
    requiresSudo: false,
    incomplete: false,
    shell: { blocked: [] },
    delegated: { conflicts: [], blocked: [] },
    counts: { owned: 1, mutated: 0, deleted: 0, removable: 1, restorable: 0 },
    ...overrides,
  };
}

describe("formatInspect", () => {
  test("renders an observed record's evidence and warns that its paths are not proven", () => {
    expect(formatInspect(sampleReport())).toEqual([
      "record rec-1",
      "source install; installed 2026-10-09; executable /home/.local/bin/mytool (installed)",
      "url https://example.com/install.sh",
      "privilege user; case-sensitive paths",
      "capture macos-heuristic, heuristic attribution, no process tree (observed)",
      "\tsegment install: 2026-10-09T00:00:00.000Z → unknown",
      "tracked 1 owned, 0 mutated, 0 deleted",
      "owned paths",
      "\t/home/.local/bin/mytool (file, present, fingerprint matches)",
      "what uninstall would do",
      "\tnote: these paths are observed, not proven to belong to this tool",
      "\twould remove /home/.local/bin/mytool (observed, not proven)",
    ]);
  });

  test("a proven record carries no observed caveat or marker", () => {
    const lines = formatInspect(
      sampleReport({
        capture: {
          backend: "linux-strace",
          completeness: "complete",
          confidence: "proven",
          segments: [{ kind: "install", startedAt: "2026-10-09T00:00:00.000Z", endedAt: "2026-10-09T00:01:00.000Z" }],
        },
      }),
    );

    expect(lines).toContain("capture linux-strace, process-tree coverage complete (proven)");
    expect(lines).toContain("\tsegment install: 2026-10-09T00:00:00.000Z → 2026-10-09T00:01:00.000Z (60.0s)");
    expect(lines).toContain("\twould remove /home/.local/bin/mytool");
    expect(lines.some((line) => line.includes("observed"))).toBe(false);
  });

  test("renders partial coverage and each segment's partial reason, including trace segments", () => {
    const lines = formatInspect(
      sampleReport({
        capture: {
          backend: "linux-strace",
          completeness: "partial",
          confidence: "observed",
          segments: [
            { kind: "install", startedAt: "2026-10-09T00:00:00.000Z", endedAt: "2026-10-09T00:00:10.000Z" },
            { kind: "trace", startedAt: "2026-10-09T01:00:00.000Z", partialReason: "a descendant daemonized" },
          ],
        },
      }),
    );

    expect(lines).toContain("capture linux-strace, process-tree coverage partial (observed)");
    expect(lines).toContain("\tsegment install: 2026-10-09T00:00:00.000Z → 2026-10-09T00:00:10.000Z (10.0s)");
    expect(lines).toContain(
      "\tsegment trace: 2026-10-09T01:00:00.000Z → unknown (a descendant daemonized)",
    );
  });

  test("omits the url line when the record has no url", () => {
    const lines = formatInspect(sampleReport({ url: "" }));
    expect(lines.some((line) => line.startsWith("url "))).toBe(false);
  });

  test("collapses a fully owned directory into one summary line and a footer", () => {
    const target = sampleReport({
      owned: [
        { path: "/h/.local/bin/pi", kind: "symlink", exists: true },
        { path: "/h/.pi", kind: "directory", exists: true },
        { path: "/h/.pi/agent", kind: "directory", exists: true },
        { path: "/h/.pi/agent/sessions", kind: "directory", exists: true },
        { path: "/h/.pi/agent/sessions/one.jsonl", kind: "file", exists: true, matchesInstalled: true },
        { path: "/h/.pi/agent/sessions/two.jsonl", kind: "file", exists: true, matchesInstalled: true },
        { path: "/h/.pi/config.json", kind: "file", exists: true, matchesInstalled: true },
      ],
      counts: { owned: 7, mutated: 0, deleted: 0, removable: 1, restorable: 0 },
      actions: [],
    });

    const lines = formatInspect(target);
    const section = lines.slice(lines.indexOf("owned paths"), lines.indexOf("what uninstall would do"));

    expect(section).toEqual([
      "owned paths",
      "\t/h/.local/bin/pi (symlink, present, no fingerprint to compare)",
      "\t/h/.pi (directory, present; 5 owned paths inside: 3 files, 2 directories; 3 fingerprints match)",
      "\t5 paths collapsed under 1 directory; uninstall still verifies each path; add --all to list them",
    ]);
  });

  test("lists absent, changed, unknown and conflicted descendants under their root", () => {
    const target = sampleReport({
      owned: [
        { path: "/h/.pi", kind: "directory", exists: true },
        { path: "/h/.pi/one", kind: "file", exists: true, matchesInstalled: true },
        { path: "/h/.pi/two", kind: "file", exists: true, matchesInstalled: true },
        { path: "/h/.pi/absent", kind: "file", exists: false },
        { path: "/h/.pi/changed", kind: "file", exists: true, matchesInstalled: false },
        { path: "/h/.pi/mystery", kind: "unknown", exists: true },
        { path: "/h/.pi/shared", kind: "file", exists: true, matchesInstalled: true },
      ],
      actions: [
        { path: "/h/.pi/one", action: "conflict", reason: "unapproved" },
        { path: "/h/.pi/shared", action: "conflict", reason: "shared-owner" },
      ],
      counts: { owned: 7, mutated: 0, deleted: 0, removable: 0, restorable: 0 },
    });

    const lines = formatInspect(target);
    const section = lines.slice(lines.indexOf("owned paths"), lines.indexOf("what uninstall would do"));

    expect(section).toEqual([
      "owned paths",
      "\t/h/.pi (directory, present; 6 owned paths inside: 5 files, 1 unknown; 3 fingerprints match, 1 changed, 1 absent)",
      "\t\t/h/.pi/absent (file, absent)",
      "\t\t/h/.pi/changed (file, present, fingerprint changed)",
      "\t\t/h/.pi/mystery (unknown, present, no fingerprint to compare)",
      "\t\t/h/.pi/shared (file, present, fingerprint matches); uninstall conflict: shared-owner",
      "\t2 paths collapsed under 1 directory; uninstall still verifies each path; add --all to list them",
    ]);
  });

  test("--all reproduces the flat owned list and leaves the uninstall section unchanged", () => {
    const target = sampleReport({
      owned: [
        { path: "/h/.local/bin/pi", kind: "symlink", exists: true },
        { path: "/h/.pi", kind: "directory", exists: true },
        { path: "/h/.pi/agent", kind: "directory", exists: true },
        { path: "/h/.pi/agent/sessions", kind: "directory", exists: true },
        { path: "/h/.pi/agent/sessions/one.jsonl", kind: "file", exists: true, matchesInstalled: true },
        { path: "/h/.pi/agent/sessions/two.jsonl", kind: "file", exists: true, matchesInstalled: true },
        { path: "/h/.pi/config.json", kind: "file", exists: true, matchesInstalled: true },
      ],
      counts: { owned: 7, mutated: 0, deleted: 0, removable: 1, restorable: 0 },
    });

    const defaultLines = formatInspect(target);
    const allLines = formatInspect(target, { all: true });
    const section = allLines.slice(allLines.indexOf("owned paths"), allLines.indexOf("what uninstall would do"));

    expect(section).toEqual([
      "owned paths",
      "\t/h/.local/bin/pi (symlink, present, no fingerprint to compare)",
      "\t/h/.pi (directory, present, no fingerprint to compare)",
      "\t/h/.pi/agent (directory, present, no fingerprint to compare)",
      "\t/h/.pi/agent/sessions (directory, present, no fingerprint to compare)",
      "\t/h/.pi/agent/sessions/one.jsonl (file, present, fingerprint matches)",
      "\t/h/.pi/agent/sessions/two.jsonl (file, present, fingerprint matches)",
      "\t/h/.pi/config.json (file, present, fingerprint matches)",
    ]);
    expect(allLines.slice(allLines.indexOf("what uninstall would do"))).toEqual(
      defaultLines.slice(defaultLines.indexOf("what uninstall would do")),
    );
  });

  test("folds routine plan actions under a fully owned directory and keeps real conflicts listed", () => {
    const target = sampleReport({
      owned: [
        { path: "/h/.pi", kind: "directory", exists: true },
        { path: "/h/.pi/one", kind: "file", exists: true, matchesInstalled: true },
        { path: "/h/.pi/two", kind: "file", exists: true, matchesInstalled: true },
        { path: "/h/.pi/three", kind: "file", exists: true, matchesInstalled: false },
      ],
      actions: [
        { path: "/h/.pi/one", action: "remove", kind: "file" },
        { path: "/h/.pi/two", action: "conflict", reason: "unapproved" },
        { path: "/h/.pi/three", action: "conflict", reason: "modified" },
        { path: "/h/.pi", action: "conflict", reason: "not-empty" },
      ],
      counts: { owned: 4, mutated: 0, deleted: 0, removable: 1, restorable: 0 },
    });

    const plan = (lines: string[]) => lines.slice(lines.indexOf("what uninstall would do"));
    expect(plan(formatInspect(target))).toEqual([
      "what uninstall would do",
      "\tnote: these paths are observed, not proven to belong to this tool",
      "\tconflict /h/.pi (not-empty); 2 more paths inside: 1 would remove, 1 unapproved",
      "\t\tconflict /h/.pi/three (modified)",
      "\t2 paths collapsed under 1 directory; uninstall still verifies each path; add --all to list them",
    ]);
    expect(plan(formatInspect(target, { all: true }))).toEqual([
      "what uninstall would do",
      "\tnote: these paths are observed, not proven to belong to this tool",
      "\twould remove /h/.pi/one (observed, not proven)",
      "\tconflict /h/.pi/two (unapproved)",
      "\tconflict /h/.pi/three (modified)",
      "\tconflict /h/.pi (not-empty)",
    ]);
  });

  test("folds the approval lines a directory approval writes for the paths inside it", () => {
    const paths = ["/h/.pi", "/h/.pi/one", "/h/.pi/two"];
    const approval = (path: string) => ({
      id: `evidence-${path}`,
      path,
      section: "owned" as const,
      origin: "trace" as const,
      attribution: "observed" as const,
      beforeImage: "unavailable" as const,
      authority: "user-approved" as const,
      approval: { action: "remove" as const, approvedAt: "2026-12-01T00:00:00.000Z", current: {} as never },
    });
    const target = sampleReport({
      owned: [
        { path: "/h/.pi", kind: "directory", exists: true },
        { path: "/h/.pi/one", kind: "file", exists: true, matchesInstalled: true },
        { path: "/h/.pi/two", kind: "file", exists: true, matchesInstalled: true },
      ],
      evidence: paths.map(approval),
    });

    expect(formatInspect(target)).toContain("\tuser approved remove for /h/.pi; 2 more paths inside: 2 approved");
    const all = formatInspect(target, { all: true });
    for (const path of paths) expect(all).toContain(`\tuser approved remove for ${path}`);
  });

  test("keeps a root flat when every descendant needs attention", () => {
    const target = sampleReport({
      owned: [
        { path: "/h/.pi", kind: "directory", exists: true },
        { path: "/h/.pi/one", kind: "file", exists: false },
        { path: "/h/.pi/two", kind: "file", exists: false },
      ],
      counts: { owned: 3, mutated: 0, deleted: 0, removable: 1, restorable: 0 },
      actions: [],
    });

    const lines = formatInspect(target);
    const section = lines.slice(lines.indexOf("owned paths"), lines.indexOf("what uninstall would do"));

    expect(section).toEqual([
      "owned paths",
      "\t/h/.pi (directory, present, no fingerprint to compare)",
      "\t/h/.pi/one (file, absent)",
      "\t/h/.pi/two (file, absent)",
    ]);
    expect(section.some((line) => line.includes("collapsed under"))).toBe(false);
  });

  test("keeps a root expanded when its own uninstall conflict needs attention", () => {
    const target = sampleReport({
      owned: [
        { path: "/h/.pi", kind: "directory", exists: true },
        { path: "/h/.pi/one", kind: "file", exists: true, matchesInstalled: true },
        { path: "/h/.pi/two", kind: "file", exists: true, matchesInstalled: true },
      ],
      actions: [{ path: "/h/.pi", action: "conflict", reason: "shared-owner" }],
      counts: { owned: 3, mutated: 0, deleted: 0, removable: 0, restorable: 0 },
    });

    const lines = formatInspect(target);
    const section = lines.slice(lines.indexOf("owned paths"), lines.indexOf("what uninstall would do"));

    expect(section).toEqual([
      "owned paths",
      "\t/h/.pi (directory, present, no fingerprint to compare)",
      "\t/h/.pi/one (file, present, fingerprint matches)",
      "\t/h/.pi/two (file, present, fingerprint matches)",
    ]);
    expect(section.some((line) => line.includes("collapsed under"))).toBe(false);
  });

  test("matches conflicts case-insensitively and still lists the affected member under the root", () => {
    const target = sampleReport({
      caseSensitive: false,
      owned: [
        { path: "/H/Pi", kind: "directory", exists: true },
        { path: "/H/Pi/One", kind: "file", exists: true, matchesInstalled: true },
        { path: "/H/Pi/Two", kind: "file", exists: true, matchesInstalled: true },
        { path: "/H/Pi/Shared", kind: "file", exists: true, matchesInstalled: true },
      ],
      actions: [{ path: "/h/pi/shared", action: "conflict", reason: "shared-owner" }],
      counts: { owned: 4, mutated: 0, deleted: 0, removable: 0, restorable: 0 },
    });

    const lines = formatInspect(target);
    const section = lines.slice(lines.indexOf("owned paths"), lines.indexOf("what uninstall would do"));

    expect(section).toEqual([
      "owned paths",
      "\t/H/Pi (directory, present; 3 owned paths inside: 3 files; 3 fingerprints match)",
      "\t\t/H/Pi/Shared (file, present, fingerprint matches); uninstall conflict: shared-owner",
      "\t2 paths collapsed under 1 directory; uninstall still verifies each path; add --all to list them",
    ]);
  });

  test("describes absent, unfingerprinted, and changed owned paths distinctly", () => {
    const lines = formatInspect(
      sampleReport({
        owned: [
          { path: "/h/gone", kind: "file", exists: false },
          { path: "/h/dir", kind: "directory", exists: true },
          { path: "/h/changed", kind: "file", exists: true, matchesInstalled: false },
        ],
        counts: { owned: 3, mutated: 0, deleted: 0, removable: 1, restorable: 0 },
        actions: [],
        delegated: { conflicts: [], blocked: [] },
      }),
    );

    expect(lines).toContain("\t/h/gone (file, absent)");
    expect(lines).toContain("\t/h/dir (directory, present, no fingerprint to compare)");
    expect(lines).toContain("\t/h/changed (file, present, fingerprint changed)");
  });

  test("describes mutated and deleted paths with restorability and later changes", () => {
    const lines = formatInspect(
      sampleReport({
        mutated: [
          { path: "/h/restorable", exists: true, restorable: true, changedSinceInstall: true },
          { path: "/h/detect-only", exists: true, restorable: false, changedSinceInstall: false },
        ],
        deleted: [{ path: "/h/deleted", exists: false, restorable: true, changedSinceInstall: false }],
        counts: { owned: 1, mutated: 2, deleted: 1, removable: 1, restorable: 0 },
      }),
    );

    expect(lines).toContain("\t/h/restorable (mutated, present, restorable, changed since install)");
    expect(lines).toContain("\t/h/detect-only (mutated, present, restoration unavailable)");
    expect(lines).toContain("\t/h/deleted (deleted, absent, restorable)");
  });

  test("lists every plan action kind, and a non-destructive plan adds no caveat", () => {
    const actions: InspectAction[] = [
      { path: "/p/skip", action: "skip", reason: "absent" },
      { path: "/p/changed", action: "detected", kind: "mutated" },
      { path: "/p/removed", action: "detected", kind: "deleted" },
      { path: "/p/conflict", action: "conflict", reason: "modified" },
    ];
    const lines = formatInspect(
      sampleReport({
        actions,
        owned: [],
        counts: { owned: 0, mutated: 0, deleted: 0, removable: 0, restorable: 0 },
      }),
    );

    expect(lines.slice(lines.indexOf("what uninstall would do") + 1)).toEqual([
      "\tskip /p/skip (absent)",
      "\tdetected /p/changed changed during install (not restored; no before-image was captured)",
      "\tdetected /p/removed was removed during install (not restored; no before-image was captured)",
      "\tconflict /p/conflict (modified)",
    ]);
  });

  test("says so plainly when there is nothing tracked to remove", () => {
    const lines = formatInspect(
      sampleReport({
        actions: [],
        owned: [],
        counts: { owned: 0, mutated: 0, deleted: 0, removable: 0, restorable: 0 },
      }),
    );
    expect(lines).toContain("\tnothing tracked to remove for mytool");
  });

  test("shell refusal takes precedence over an empty action list", () => {
    const lines = formatInspect(sampleReport({ actions: [], shell: { blocked: ["/home/.zshrc"] } }));
    expect(lines).toContain("\tblocked shell edit: /home/.zshrc (no supported edit provenance or before-image; manual reconciliation required)");
    expect(lines).toContain("\tno cleanup actions will be applied");
    expect(lines.some((line) => line.includes("nothing tracked to remove"))).toBe(false);
    expect(lines.some((line) => line.includes("would remove"))).toBe(false);
  });

  test("human shell refusals preserve delegated reasons alongside them", () => {
    const lines = formatInspect(sampleReport({
      shell: { blocked: ["/home/.zshrc"] },
      delegated: { conflicts: [], blocked: ["unverified package scope"] },
    }));
    expect(lines).toContain("\tblocked: unverified package scope");
    expect(lines).toContain("\tno cleanup actions will be applied");
    expect(lines.some((line) => line.includes("would remove"))).toBe(false);
  });

  test("shows blocked delegation, sudo, and shared conflicts without promising cleanup", () => {
    const lines = formatInspect(
      sampleReport({
        name: "acmetool",
        actions: [{ path: "/home/.bun/bin/acmetool", action: "remove", kind: "symlink" }],
        requiresSudo: true,
        delegated: {
          managedBy: { manager: "bun", package: "@acme/tool" },
          managedInstall: { kind: "pi-managed-install", layout: "releases-v1", root: "/home/.pi/install" },
          blocked: ["unverified scope requires manual reconciliation"],
          conflicts: ["conflict: delegated removal of /x overlaps /x/y, claimed by other"],
        },
        counts: { owned: 1, mutated: 0, deleted: 0, removable: 1, restorable: 0 },
      }),
    );

    const fromPlan = lines.slice(lines.indexOf("what uninstall would do") + 1);
    expect(fromPlan).toEqual([
      "\tblocked: unverified scope requires manual reconciliation",
      "\tno cleanup actions will be applied",
      "\tsome entries require an administrator to reconcile",
      "\tdelegated-removal conflict: conflict: delegated removal of /x overlaps /x/y, claimed by other",
    ]);
  });
});

describe("inspect CLI", () => {
  test("requires a tool name or record id", async () => {
    expect((await runCliResult(["inspect"], makeHome())).code).toBe(EXIT_USAGE);
    // A flag where the selector belongs is a usage error, not a selector named "--json".
    expect((await runCliResult(["inspect", "--json"], makeHome())).code).toBe(EXIT_USAGE);
  });

  test("an unknown tool exits with the not-found code", async () => {
    const home = makeHome();
    writeRecords(home, [record()]);
    expect((await runCliResult(["inspect", "nope"], home)).code).toBe(EXIT_NOT_FOUND);
  });

  test("a shared name is ambiguous, lists the ids, and exits with the ambiguous code", async () => {
    const home = makeHome();
    writeRecords(home, [record({ id: "rec-a", name: "dup" }), record({ id: "rec-b", name: "dup" })]);
    const result = await runCliResult(["inspect", "dup"], home);
    expect(result.code).toBe(EXIT_AMBIGUOUS);
    expect(`${result.stdout}\n${result.stderr}`).toContain("rec-a");
    expect(`${result.stdout}\n${result.stderr}`).toContain("rec-b");

    const json = await runCliResult(["inspect", "dup", "--json"], home);
    expect(json.code).toBe(EXIT_AMBIGUOUS);
    expect(JSON.parse(json.stdout)).toEqual({
      ok: false,
      error: {
        code: "inspect-ambiguous",
        message: "2 tracked installs are named dup; select one by record id",
      },
    });
  });

  test("a record id selects one of several same-named records", async () => {
    const home = makeHome();
    writeRecords(home, [record({ id: "rec-a", name: "dup" }), record({ id: "rec-b", name: "dup" })]);
    const result = await runCliResult(["inspect", "rec-b", "--json"], home);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, command: "inspect", tool: { id: "rec-b", name: "dup" } });
  });

  test("inspects a real install and leaves every file and the records file untouched", async () => {
    const home = makeHome();
    const binary = join(home, ".local", "bin", "mytool");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(binary, "installed");
    writeRecords(home, [
      record({
        executable: binary,
        owned: [{ path: binary, kind: "file", installedHash: sha256("installed") }],
        mutated: [{ path: join(home, ".config", "mytool.conf"), installedHash: sha256("after") }],
      }),
    ]);
    const recordsBefore = readRecordsRaw(home);
    const binaryBefore = readFileSync(binary, "utf8");

    const result = await runCliResult(["inspect", "mytool"], home);
    expect(result.code).toBe(0);

    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).toContain("record rec-1");
    expect(output).toContain(binary);
    expect(output).toContain("what uninstall would do");
    // Read-only: the records file is byte-identical and the tracked file was not touched.
    expect(readRecordsRaw(home)).toBe(recordsBefore);
    expect(readFileSync(binary, "utf8")).toBe(binaryBefore);
  });

  test("--all restores the flat list and JSON is identical with and without it", async () => {
    const home = makeHome();
    const executable = join(home, ".local", "bin", "pi");
    const root = join(home, ".pi");
    const agent = join(root, "agent");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    mkdirSync(agent, { recursive: true });
    writeFileSync(executable, "#!/bin/sh\n");
    writeFileSync(join(agent, "one"), "one");
    writeFileSync(join(agent, "two"), "two");
    writeRecords(home, [
      record({
        name: "pi",
        executable,
        owned: [
          { path: executable, kind: "file", installedHash: sha256("#!/bin/sh\n") },
          { path: root, kind: "directory" },
          { path: agent, kind: "directory" },
          { path: join(agent, "one"), kind: "file", installedHash: sha256("one") },
          { path: join(agent, "two"), kind: "file", installedHash: sha256("two") },
        ],
      }),
    ]);

    const collapsed = await runCliResult(["inspect", "pi"], home);
    expect(collapsed.code).toBe(0);
    const output = `${collapsed.stdout}\n${collapsed.stderr}`;
    const section = output.slice(output.indexOf("owned paths"), output.indexOf("what uninstall would do"));
    expect(section).toContain(`${root} (directory, present; 3 owned paths inside: 2 files, 1 directory; 2 fingerprints match)`);
    expect(section).toContain("3 paths collapsed under 1 directory");
    expect(section).not.toContain(join(agent, "one"));

    const all = await runCliResult(["inspect", "pi", "--all"], home);
    expect(all.code).toBe(0);
    const allOutput = `${all.stdout}\n${all.stderr}`;
    const allSection = allOutput.slice(allOutput.indexOf("owned paths"), allOutput.indexOf("what uninstall would do"));
    expect(allSection).toContain(`${join(agent, "one")} (file, present, fingerprint matches)`);
    expect(allSection).not.toContain("collapsed under");

    const json = await runCliResult(["--json", "inspect", "pi"], home);
    const jsonAll = await runCliResult(["--json", "inspect", "pi", "--all"], home);
    expect(json.code).toBe(0);
    expect(jsonAll.stdout).toBe(json.stdout);
  });

  test("JSON mode prints one parseable document with the whole report and a partial state", async () => {
    const home = makeHome();
    writeRecords(home, [
      record({
        executable: join(home, "missing", "tool"),
        owned: [{ path: join(home, "missing", "tool"), kind: "file", installedHash: sha256("x") }],
      }),
    ]);
    const result = await runCliResult(["inspect", "mytool", "--json"], home);

    expect(result.code).toBe(0);
    const document = JSON.parse(result.stdout) as {
      ok: boolean;
      command: string;
      tool: { id: string; name: string; state: string; counts: { owned: number; removable: number } };
    };
    expect(document.ok).toBe(true);
    expect(document.command).toBe("inspect");
    expect(document.tool.id).toBe("rec-1");
    expect(document.tool.name).toBe("mytool");
    // The tracked executable is gone, so the record is only partially installed.
    expect(document.tool.state).toBe("partial");
    expect(document.tool.counts).toMatchObject({ owned: 1, removable: 0 });
    // stdout is the JSON document alone, with no human lines before or after it.
    expect(result.stdout.trim().startsWith("{")).toBe(true);
    expect(result.stdout.trim().endsWith("}")).toBe(true);
  });

  test("JSON mode reports a missing tool as a structured error", async () => {
    const home = makeHome();
    writeRecords(home, [record()]);
    const result = await runCliResult(["inspect", "nope", "--json"], home);

    expect(result.code).toBe(EXIT_NOT_FOUND);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      error: { code: "inspect-not-found", message: "no tracked install matches nope" },
    });
  });
});
