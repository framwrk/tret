import { RealFsInspector, captureBaseline } from "../lib/capture/linux/inspect";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { FileStorage } from "../lib/store";
import type { RecordV3 } from "../types";
import { join } from "node:path";
import { parseStraceOutput } from "../lib/capture/linux/strace";
import { reconstruct } from "../lib/capture/linux/reconstruct";
import { resumeOperation } from "../lib/recovery";
import { tmpdir } from "node:os";

const roots: string[] = [];
afterEach(() => {
  for (const home of roots.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function cli(home: string, args: string[]) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../index.ts"), "--json", ...args], {
    env: { ...process.env, HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}

type Manifest = Record<string, { type: "file" | "directory" | "symlink"; mode?: number; text?: string }>;

/** An independent manifest of node types, bytes, link text and ordinary modes. */
function manifest(root: string, prefix = ""): Manifest {
  const result: Manifest = {};
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    const key = prefix + name;
    const node = lstatSync(path);
    if (node.isSymbolicLink()) result[key] = { type: "symlink", text: readlinkSync(path) };
    else if (node.isDirectory()) {
      result[key] = { type: "directory", mode: node.mode & 0o7777 };
      Object.assign(result, manifest(path, key + "/"));
    } else result[key] = { type: "file", mode: node.mode & 0o7777, text: readFileSync(path, "utf8") };
  }
  return result;
}

test("symlinks, empty directories, node-type replacements and directory modes round-trip after approval", async () => {
  const home = mkdtempSync(join(tmpdir(), "tret-metadata-roundtrip-"));
  roots.push(home);
  const scope = join(home, "scope");
  mkdirSync(scope);
  const path = (name: string) => join(scope, name);
  symlinkSync("../shared/tool", path("link"));
  mkdirSync(path("empty"));
  chmodSync(path("empty"), 0o750);
  writeFileSync(path("conf"), "original config\n");
  chmodSync(path("conf"), 0o640);
  symlinkSync("old-target", path("swap"));
  symlinkSync("first", path("retarget"));
  mkdirSync(path("modes"));
  chmodSync(path("modes"), 0o755);
  writeFileSync(path("sentinel"), "unrelated\n");
  const backups = { enabled: true, sizeLimitBytes: 1024 };
  const { baseline, beforeImages } = await captureBaseline([scope], { home, backups });
  const before = manifest(scope);

  // The installer's real effects, followed by the strace lines that observed them.
  unlinkSync(path("link"));
  rmdirSync(path("empty"));
  unlinkSync(path("conf"));
  symlinkSync("/installed/conf", path("conf"));
  unlinkSync(path("swap"));
  writeFileSync(path("swap"), "installed file\n");
  unlinkSync(path("retarget"));
  symlinkSync("second", path("retarget"));
  chmodSync(path("modes"), 0o777);
  writeFileSync(join(path("modes"), "user-data"), "later user work\n");
  const lines = [
    `9 1.000001 unlinkat(AT_FDCWD, "${path("link")}", 0) = 0`,
    `9 1.000002 unlinkat(AT_FDCWD, "${path("empty")}", AT_REMOVEDIR) = 0`,
    `9 1.000003 unlinkat(AT_FDCWD, "${path("conf")}", 0) = 0`,
    `9 1.000004 symlinkat("/installed/conf", AT_FDCWD, "${path("conf")}") = 0`,
    `9 1.000005 unlinkat(AT_FDCWD, "${path("swap")}", 0) = 0`,
    `9 1.000006 openat(AT_FDCWD, "${path("swap")}", O_WRONLY|O_CREAT|O_TRUNC, 0644) = 3`,
    `9 1.000007 unlinkat(AT_FDCWD, "${path("retarget")}", 0) = 0`,
    `9 1.000008 symlinkat("second", AT_FDCWD, "${path("retarget")}") = 0`,
    `9 1.000009 fchmodat(AT_FDCWD, "${path("modes")}", 0777, 0) = 0`,
  ];
  const reconstructed = await reconstruct({
    baseline,
    inspector: new RealFsInspector(),
    roots: [scope],
    fallbackAt: 1,
    traced: parseStraceOutput(lines.join("\n"), { roots: [scope] }),
  });

  const storage = new FileStorage({ homeDir: home });
  const record: RecordV3 = {
    id: "metadata",
    name: "metadata",
    source: "install",
    url: "https://example.com/install.sh",
    installedAt: "2026-12-04",
    executable: path("swap"),
    scriptSha256: "a".repeat(64),
    privilege: "user",
    caseSensitive: true,
    owned: [],
    mutated: [],
    deleted: [],
    captureSettings: { enabled: true, backups },
    capture: { backend: "pending", completeness: "partial", segments: [{ kind: "install", startedAt: "2026-12-04" }] },
  };
  let id = "";
  await storage.withOperation(async () => {
    for (const bytes of beforeImages.values()) await storage.putBlob(bytes);
    let operation = storage.operations.begin("install");
    id = operation.id;
    operation = storage.operations.checkpoint(operation, { stage: "running", checkpoint: record, pins: [...beforeImages.keys()] });
    storage.operations.checkpoint(operation, {
      stage: "captured",
      capture: { backend: "linux-strace", completeness: "complete", events: reconstructed.events },
    });
  });
  await resumeOperation(storage, id);
  const recorded = (await storage.loadRecords())[0]!;
  expect(recorded.deleted).toEqual([
    { path: path("empty"), kind: "directory", mode: 0o750 },
    { path: path("link"), kind: "symlink", linkTarget: "../shared/tool" },
  ]);
  expect(recorded.mutated).toContainEqual({
    path: path("retarget"), kind: "symlink", linkTarget: "first", installedKind: "symlink", installedLinkTarget: "second",
  });
  expect(recorded.mutated).toContainEqual({ path: path("modes"), kind: "directory", mode: 0o755, installedKind: "directory" });

  // Nothing is restored without per-path approval.
  expect((await cli(home, ["uninstall", "metadata", "--yes"])).code).toBe(5);
  expect(manifest(scope)).not.toEqual(before);
  for (const name of ["link", "empty", "conf", "swap", "retarget", "modes"]) {
    const approved = await cli(home, ["approve", "metadata", path(name), "--restore", "--yes"]);
    expect({ name, ...approved }).toMatchObject({ name, code: 0 });
  }
  const restored = await cli(home, ["uninstall", "metadata", "--yes", "--approved-only"]);
  expect(restored).toMatchObject({ code: 0 });

  const after = manifest(scope);
  expect(after["modes/user-data"]).toEqual({ type: "file", mode: expect.any(Number), text: "later user work\n" });
  delete after["modes/user-data"];
  expect(after).toEqual(before);
  expect(readFileSync(path("sentinel"), "utf8")).toBe("unrelated\n");
});

test("approval refuses an in-place mode restore the owner could not verify", async () => {
  const home = mkdtempSync(join(tmpdir(), "tret-metadata-locked-"));
  roots.push(home);
  const scope = join(home, "scope");
  const locked = join(scope, "locked");
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0o755);
  const backups = { enabled: true, sizeLimitBytes: 1024 };
  const { baseline } = await captureBaseline([scope], { home, backups });
  chmodSync(locked, 0o000);
  try {
    const reconstructed = await reconstruct({
      baseline,
      inspector: new RealFsInspector(),
      roots: [scope],
      fallbackAt: 1,
      traced: parseStraceOutput(`9 1.000001 fchmodat(AT_FDCWD, "${locked}", 0000, 0) = 0`, { roots: [scope] }),
    });
    const storage = new FileStorage({ homeDir: home });
    const record: RecordV3 = {
      id: "locked", name: "locked", source: "install", url: "https://example.com/install.sh", installedAt: "2026-12-04",
      executable: locked, scriptSha256: "a".repeat(64), privilege: "user", caseSensitive: true,
      owned: [], mutated: [], deleted: [], captureSettings: { enabled: true, backups },
      capture: { backend: "pending", completeness: "partial", segments: [{ kind: "install", startedAt: "2026-12-04" }] },
    };
    let id = "";
    await storage.withOperation(async () => {
      let operation = storage.operations.begin("install");
      id = operation.id;
      operation = storage.operations.checkpoint(operation, { stage: "running", checkpoint: record, pins: [] });
      storage.operations.checkpoint(operation, { stage: "captured", capture: { backend: "linux-strace", completeness: "complete", events: reconstructed.events } });
    });
    await resumeOperation(storage, id);
    expect((await storage.loadRecords())[0]!.mutated).toContainEqual({ path: locked, kind: "directory", mode: 0o755, installedKind: "directory" });
    const approved = await cli(home, ["approve", "locked", locked, "--restore", "--yes"]);
    expect(approved.code).not.toBe(0);
    expect(lstatSync(locked).mode & 0o777).toBe(0o000);
  } finally {
    chmodSync(locked, 0o755);
  }
});
