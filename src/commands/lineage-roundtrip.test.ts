import { MemoryBaseline, RealFsInspector, captureBaseline } from "../lib/capture/linux/inspect";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { FileStorage } from "../lib/store";
import type { RecordV3 } from "../types";
import { dlopen } from "bun:ffi";
import { join } from "node:path";
import { normalizeJournal } from "../lib/journal/normalize";
import { parseStraceOutput } from "../lib/capture/linux/strace";
import { reconstruct } from "../lib/capture/linux/reconstruct";
import { resumeOperation } from "../lib/recovery";
import { tmpdir } from "node:os";

const roots: string[] = [];
afterEach(() => {
  for (const home of roots.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "tret-lineage-"));
  roots.push(home);
  const scope = join(home, "scope");
  mkdirSync(scope);
  return { home, scope, path: (name: string) => join(scope, name) };
}

/** Real no-replace rename, so the kernel proves the destination was absent. */
function renameNoReplace(from: string, to: string) {
  const symbol = process.platform === "darwin" ? "renameatx_np" : "renameat2";
  const library = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    [symbol]: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
  });
  try {
    const cwd = process.platform === "darwin" ? -2 : -100;
    expect(library.symbols[symbol]!(cwd, Buffer.from(from + "\0"), cwd, Buffer.from(to + "\0"), process.platform === "darwin" ? 4 : 1)).toBe(0);
  } finally {
    library.close();
  }
}

async function effects(scope: string, baseline: MemoryBaseline, lines: string[], backups = { enabled: false, sizeLimitBytes: 1024 }) {
  const result = await reconstruct({
    baseline,
    inspector: new RealFsInspector(),
    roots: [scope],
    fallbackAt: 1,
    traced: parseStraceOutput(lines.join("\n"), { roots: [scope] }),
  });
  return {
    ...normalizeJournal({ journal: { backend: "linux-strace", completeness: "complete", events: result.events }, caseSensitive: true, backups }),
    events: result.events,
    notes: result.diagnostics,
  };
}

const at = (index: number) => `9 1.${String(index).padStart(6, "0")}`;

describe("directory rename lineage", () => {
  test("a fully enumerated directory move keeps each descendant's window-start state at its old name", async () => {
    const { home, scope, path } = fixture();
    mkdirSync(path("a/sub"), { recursive: true });
    writeFileSync(path("a/f"), "user file");
    writeFileSync(path("a/sub/g"), "nested");
    symlinkSync("f", path("a/link"));
    const { baseline } = await captureBaseline([scope], { home, backups: { enabled: false, sizeLimitBytes: 1024 } });
    renameSync(path("a"), path("b"));
    const result = await effects(scope, baseline, [`${at(1)} rename("${path("a")}", "${path("b")}") = 0`]);
    expect(result.notes).toEqual([]);
    expect(result.deleted.map((entry) => entry.path)).toEqual([path("a"), path("a/f"), path("a/link"), path("a/sub"), path("a/sub/g")]);
    expect(result.deleted).toContainEqual({ path: path("a/link"), kind: "symlink", linkTarget: "f" });
    expect(result.owned.map((entry) => entry.path)).toEqual([path("b/f"), path("b/link"), path("b/sub"), path("b/sub/g")]);
    // A plain rename does not prove the destination directory itself was absent.
    expect(result.mutated).toEqual([{ path: path("b"), installedKind: "directory" }]);
    expect(result.events.filter((event) => event.type === "observation")).toEqual([]);
  });

  test("chains compose, removed descendants are not revived and later edits stay attributed", async () => {
    const { home, scope, path } = fixture();
    mkdirSync(path("a"));
    writeFileSync(path("a/gone"), "removed first");
    writeFileSync(path("a/kept"), "kept");
    const { baseline } = await captureBaseline([scope], { home, backups: { enabled: false, sizeLimitBytes: 1024 } });
    unlinkSync(path("a/gone"));
    renameSync(path("a"), path("b"));
    renameSync(path("b"), path("c"));
    writeFileSync(path("c/new"), "created after the move");
    const result = await effects(scope, baseline, [
      `${at(1)} unlinkat(AT_FDCWD, "${path("a/gone")}", 0) = 0`,
      `${at(2)} rename("${path("a")}", "${path("b")}") = 0`,
      `${at(3)} rename("${path("b")}", "${path("c")}") = 0`,
      `${at(4)} openat(AT_FDCWD, "${path("c/new")}", O_WRONLY|O_CREAT|O_EXCL, 0644) = 3`,
    ]);
    expect(result.deleted.map((entry) => entry.path)).toEqual([path("a"), path("a/gone"), path("a/kept"), path("b")]);
    // A plain rename cannot prove the intermediate name was absent, so it stays a detect-only removal.
    expect(result.deleted.at(-1)).toEqual({ path: path("b") });
    expect(result.owned.map((entry) => entry.path)).toEqual([path("c/kept"), path("c/new")]);
    expect([...result.owned, ...result.mutated, ...result.deleted].some((entry) => entry.path.startsWith(path("b/")))).toBe(false);
  });

  test("a directory created in the window moves with its created contents", async () => {
    const { home, scope, path } = fixture();
    const { baseline } = await captureBaseline([scope], { home, backups: { enabled: false, sizeLimitBytes: 1024 } });
    mkdirSync(path("tmp"));
    writeFileSync(path("tmp/x"), "payload");
    renameNoReplace(path("tmp"), path("final"));
    const result = await effects(scope, baseline, [
      `${at(1)} mkdir("${path("tmp")}", 0755) = 0`,
      `${at(2)} openat(AT_FDCWD, "${path("tmp/x")}", O_WRONLY|O_CREAT|O_EXCL, 0644) = 3`,
      `${at(3)} renameat2(AT_FDCWD, "${path("tmp")}", AT_FDCWD, "${path("final")}", RENAME_NOREPLACE) = 0`,
    ]);
    expect(result.owned.map((entry) => entry.path)).toEqual([path("final"), path("final/x")]);
    expect(result.mutated).toEqual([]);
    expect(result.deleted).toEqual([]);
  });

  test("a directory that stops being a directory during enumeration is never proven complete", async () => {
    const { home, scope, path } = fixture();
    mkdirSync(path("real"));
    writeFileSync(path("real/x"), "not moved");
    mkdirSync(path("a"));
    const real = new RealFsInspector();
    // The directory is reported as a link when lstat runs, as if it were swapped after readdir.
    const inspector = Object.assign(Object.create(real) as RealFsInspector, {
      inspect: async (candidate: string, options?: { hash?: boolean }) =>
        candidate === path("a") ? { kind: "symlink" as const, target: path("real") } : real.inspect(candidate, options),
    });
    const { baseline } = await captureBaseline([scope], { home, inspector, backups: { enabled: false, sizeLimitBytes: 1024 } });
    expect(baseline.subtreeComplete(path("a"))).toBe(false);
    expect(baseline.state(path("a/x"))).toBe("unknown");
  });

  test("an incompletely enumerated or exchanged subtree stays uncertain", async () => {
    const { home, scope, path } = fixture();
    mkdirSync(path("a/node_modules"), { recursive: true });
    writeFileSync(path("a/node_modules/dep"), "unwalked");
    writeFileSync(path("a/f"), "user file");
    const { baseline } = await captureBaseline([scope], { home, backups: { enabled: false, sizeLimitBytes: 1024 } });
    expect(baseline.subtreeComplete(path("a"))).toBe(false);
    renameSync(path("a"), path("b"));
    const result = await effects(scope, baseline, [`${at(1)} rename("${path("a")}", "${path("b")}") = 0`]);
    expect(result.notes).toContain("directory rename lineage is uncertain; known descendants require reconciliation");
    expect(result.owned).toEqual([]);
    expect(result.events.some((event) => event.type === "observation" && event.reason === "rename-descendant")).toBe(true);
  });
});

async function cli(home: string, args: string[]) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../index.ts"), "--json", ...args], {
    env: { ...process.env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out };
}

function manifest(root: string, prefix = ""): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    const node = lstatSync(path);
    const key = prefix + name;
    if (node.isSymbolicLink()) result[key] = `symlink ${readlinkSync(path)}`;
    else if (node.isDirectory()) {
      result[key] = `directory ${(node.mode & 0o7777).toString(8)}`;
      Object.assign(result, manifest(path, key + "/"));
    } else result[key] = `file ${(node.mode & 0o7777).toString(8)} ${readFileSync(path, "utf8")}`;
  }
  return result;
}

test("an approved no-replace directory move round-trips to the window-start manifest", async () => {
  const { home, scope, path } = fixture();
  mkdirSync(path("app/sub"), { recursive: true });
  chmodSync(path("app"), 0o750);
  writeFileSync(path("app/config"), "user config\n");
  chmodSync(path("app/config"), 0o640);
  writeFileSync(path("app/sub/data"), "nested data\n");
  symlinkSync("config", path("app/link"));
  writeFileSync(path("sentinel"), "unrelated\n");
  const backups = { enabled: true, sizeLimitBytes: 1024 };
  const { baseline, beforeImages } = await captureBaseline([scope], { home, backups });
  const before = manifest(scope);
  renameNoReplace(path("app"), path("app.old"));
  const reconstructed = await reconstruct({
    baseline,
    inspector: new RealFsInspector(),
    roots: [scope],
    fallbackAt: 1,
    traced: parseStraceOutput(
      `${at(1)} renameat2(AT_FDCWD, "${path("app")}", AT_FDCWD, "${path("app.old")}", RENAME_NOREPLACE) = 0`,
      { roots: [scope] },
    ),
  });
  const storage = new FileStorage({ homeDir: home });
  const record: RecordV3 = {
    id: "lineage", name: "lineage", source: "install", url: "https://example.com/install.sh", installedAt: "2026-12-04",
    executable: path("app.old/config"), scriptSha256: "a".repeat(64), privilege: "user", caseSensitive: true,
    owned: [], mutated: [], deleted: [], captureSettings: { enabled: true, backups },
    capture: { backend: "pending", completeness: "partial", segments: [{ kind: "install", startedAt: "2026-12-04" }] },
  };
  let id = "";
  await storage.withOperation(async () => {
    for (const bytes of beforeImages.values()) await storage.putBlob(bytes);
    let operation = storage.operations.begin("install");
    id = operation.id;
    operation = storage.operations.checkpoint(operation, { stage: "running", checkpoint: record, pins: [...beforeImages.keys()] });
    storage.operations.checkpoint(operation, { stage: "captured", capture: { backend: "linux-strace", completeness: "complete", events: reconstructed.events } });
  });
  await resumeOperation(storage, id);
  const recorded = (await storage.loadRecords())[0]!;
  expect(recorded.owned.map((entry) => entry.path)).toEqual([path("app.old"), path("app.old/config"), path("app.old/link"), path("app.old/sub"), path("app.old/sub/data")]);
  expect(recorded.deleted.find((entry) => entry.path === path("app/config"))?.beforeBlob).toBeDefined();

  // A restored parent must exist before its children can be approved, so cleanup takes rounds.
  for (let round = 0; round < 4 && (await storage.loadRecords()).length; round++) {
    const current = (await storage.loadRecords())[0]!;
    for (const entry of current.owned) await cli(home, ["approve", "lineage", entry.path, "--remove", "--yes"]);
    for (const entry of current.deleted) await cli(home, ["approve", "lineage", entry.path, "--restore", "--yes"]);
    expect((await cli(home, ["uninstall", "lineage", "--yes", "--approved-only"])).code).toBe(0);
  }
  expect(await storage.loadRecords()).toEqual([]);
  expect(existsSync(path("app.old"))).toBe(false);
  expect(manifest(scope)).toEqual(before);
});
