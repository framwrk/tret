import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { RecordV3 } from "../types";
import { approveFixtureCandidates } from "../lib/fixtures/approve-candidates";
import { formatCandidatePaths } from "./find";
import { join } from "node:path";
import { tmpdir } from "node:os";

const BUN = process.execPath;
const TRET = join(import.meta.dir, "..", "..", "index.ts");

const dirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function runCli(args: string[], home: string, extraEnv: Record<string, string> = {}): Promise<number> {
  return (await runCliOutput(args, home, extraEnv)).code;
}

async function runCliOutput(
  args: string[],
  home: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; output: string; stdout: string }> {
  await approveFixtureCandidates(home, args);
  const proc = Bun.spawn([BUN, TRET, ...args], {
    env: { ...process.env, ...extraEnv, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  // `log` writes to the terminal, not a piped stdout, so read the combined output.
  return { code, stdout, output: `${stdout}\n${stderr}` };
}

type StoredRecord = {
  name: string;
  source: string;
  capture: { completeness: string; segments: { kind: string }[] };
  owned: { path: string; kind: string; installedHash?: string }[];
};

describe("formatCandidatePaths", () => {
  function candidateRecord(owned: RecordV3["owned"]): RecordV3 {
    return {
      id: "rec-1",
      name: "mytool",
      source: "find",
      url: "",
      installedAt: "2026-10-09T00:00:00.000Z",
      executable: "",
      scriptSha256: "",
      capture: { backend: "find", completeness: "heuristic", segments: [] },
      privilege: "user",
      caseSensitive: true,
      owned,
      mutated: [],
      deleted: [],
    };
  }

  test("collapses a fully owned directory into one line", () => {
    const owned = [
      { path: "/h/.pi", kind: "directory" as const },
      { path: "/h/.pi/one", kind: "file" as const, installedHash: "a".repeat(64) },
      { path: "/h/.pi/two", kind: "file" as const, installedHash: "b".repeat(64) },
    ];

    expect(formatCandidatePaths(owned, candidateRecord(owned))).toEqual([
      "\t/h/.pi (directory; 2 candidate paths inside: 2 files)",
      "\t2 paths collapsed under 1 directory; uninstall still verifies each path; run tret inspect rec-1 --all to list them",
    ]);
  });

  test("keeps an unknown candidate under its root instead of folding it into the count", () => {
    const owned = [
      { path: "/h/.pi", kind: "directory" as const },
      { path: "/h/.pi/known", kind: "file" as const, installedHash: "a".repeat(64) },
      { path: "/h/.pi/known-two", kind: "file" as const, installedHash: "b".repeat(64) },
      { path: "/h/.pi/special", kind: "unknown" as const },
    ];

    expect(formatCandidatePaths(owned, candidateRecord(owned))).toEqual([
      "\t/h/.pi (directory; 3 candidate paths inside: 2 files, 1 unknown)",
      "\t\t/h/.pi/special (unknown)",
      "\t2 paths collapsed under 1 directory; uninstall still verifies each path; run tret inspect rec-1 --all to list them",
    ]);
  });

  test("leaves a single candidate as its own line", () => {
    const owned = [{ path: "/h/.local/bin/pi", kind: "symlink" as const }];
    expect(formatCandidatePaths(owned, candidateRecord(owned))).toEqual(["\t/h/.local/bin/pi (symlink)"]);
  });
});

describe("find", () => {
  test("adopts an installed command as a fingerprinted v3 record", async () => {
    const home = makeDir("tret-find-home-");
    const bin = makeDir("tret-find-bin-");
    const tool = join(bin, "adoptme");
    writeFileSync(tool, "#!/bin/sh\necho adoptme\n");
    chmodSync(tool, 0o755);

    const code = await runCli(["find", "adoptme"], home, { PATH: `${bin}:${process.env.PATH ?? ""}` });
    expect(code).toBe(0);

    const file = JSON.parse(readFileSync(join(home, ".tret", "records.json"), "utf8")) as {
      version: number;
      records: StoredRecord[];
    };
    expect(file.version).toBe(4);
    const record = file.records.find((entry) => entry.name === "adoptme");
    expect(record).toBeDefined();
    expect(record?.source).toBe("find");
    expect(record?.capture.completeness).toBe("heuristic");
    expect(record?.capture.segments[0]?.kind).toBe("find");
    const owned = record?.owned.find((entry) => entry.path === tool);
    expect(owned?.kind).toBe("file");
    expect(owned?.installedHash).toBeDefined();
  });

  test("inventories an adopted folder and plans a safe uninstall of its contents", async () => {
    // Exotic on purpose: find also scans the real /opt/homebrew/bin and /usr/local/bin.
    const name = "tretfindnest";
    const home = makeDir("tret-find-home-");
    const bin = makeDir("tret-find-bin-");
    const tool = join(bin, name);
    const folder = join(home, `.${name}`);
    const state = join(folder, "state.txt");
    const edited = join(folder, "edited.txt");
    mkdirSync(join(folder, "bin"), { recursive: true });
    writeFileSync(join(folder, "bin", name), "#!/bin/sh\n");
    writeFileSync(state, "state\n");
    writeFileSync(edited, "before\n");
    writeFileSync(tool, "#!/bin/sh\n");
    chmodSync(tool, 0o755);

    const code = await runCli(["find", name], home, { PATH: `${bin}:${process.env.PATH ?? ""}` });
    expect(code).toBe(0);

    const file = JSON.parse(readFileSync(join(home, ".tret", "records.json"), "utf8")) as {
      records: StoredRecord[];
    };
    const record = file.records.find((entry) => entry.name === name);
    const byPath = new Map((record?.owned ?? []).map((entry) => [entry.path, entry]));
    expect(byPath.get(folder)?.kind).toBe("directory");
    expect(byPath.get(join(folder, "bin", name))?.installedHash).toBeDefined();
    expect(byPath.get(state)?.installedHash).toBeDefined();

    // A file edited after adoption keeps its record hash, so uninstall removes the verified paths,
    // reports the edit, and never deletes the folder around it.
    writeFileSync(edited, "user edit\n");
    const dryRun = await runCliOutput(["uninstall", name, "--dry-run"], home);
    expect(dryRun.code).toBe(5);
    // The verified removals fold into the folder line; the edited file stays listed beneath it.
    expect(dryRun.output).not.toContain(`would remove ${state}`);
    expect(dryRun.output).toContain(`conflict ${folder} (not-empty); 3 more paths inside: 3 would remove`);
    expect(dryRun.output).toContain(`\t\tconflict ${edited} (modified)`);
    expect(dryRun.output).toContain("3 paths collapsed under 1 directory");

    const flat = await runCliOutput(["uninstall", name, "--dry-run", "--all"], home);
    expect(flat.code).toBe(5);
    expect(flat.output).toContain(`would remove ${state}`);
    expect(flat.output).toContain(`conflict ${edited} (modified)`);
    expect(flat.output).toContain(`conflict ${folder} (not-empty)`);
    expect(flat.output).not.toContain("collapsed under");
  });
});

test("find lists the exact candidates and a later descendant has no approval", async () => {
  const home = makeDir("tret-find-scope-");
  const name = "tretfindscope";
  const folder = join(home, `.${name}`);
  const tool = join(folder, name);
  const existing = join(folder, "existing");
  const later = join(folder, "later");
  mkdirSync(folder);
  writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(existing, "keep");
  const result = await runCliOutput(["find", name, "--json"], home, { PATH: `${folder}:${process.env.PATH ?? ""}` });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    cleanupAuthority: "none",
    candidates: expect.arrayContaining([{ path: existing, kind: "file", installedHash: expect.any(String) }]),
  });
  expect(await runCli(["approve", name, tool, "--remove", "--yes"], home)).toBe(0);
  writeFileSync(later, "new user data");
  const child = Bun.spawn([BUN, TRET, "uninstall", name, "--approved-only", "--yes"], {
    env: { ...process.env, HOME: home }, stdin: "ignore", stdout: "ignore", stderr: "ignore",
  });
  expect(await child.exited).toBe(0);
  expect(existsSync(tool)).toBe(false);
  expect(readFileSync(existing, "utf8")).toBe("keep");
  expect(readFileSync(later, "utf8")).toBe("new user data");
});
