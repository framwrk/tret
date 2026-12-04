import { deepStrictEqual, equal } from "node:assert/strict";
import { join, resolve } from "node:path";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const binary = process.argv[2];
if (!binary) throw new Error("pass the path to the compiled tret artifact");
const host = process.platform === "darwin" ? "macos" : "linux";
const home = mkdtempSync(join(tmpdir(), "tret-artifact-acceptance-"));
const scope = join(home, "scope");
const started = performance.now();
const file = (bytes: string, mode = 0o600) => ({ kind: "file", bytes, mode });
const before = {
  config: file("original config\n"),
  deleted: file("restore these bytes\n", 0o640),
  sentinel: file("unrelated user content\n"),
};
const installed = {
  config: file("installer config\n"),
  fixture: file("#!/bin/sh\nexit 0\n", 0o755),
  link: { kind: "symlink", target: "fixture" },
  sentinel: before.sentinel,
};
const script = [
  "#!/bin/sh",
  "set -eC",
  "umask 077",
  "cd \"$HOME/scope\"",
  "printf 'installer config\\n' >| config",
  "rm deleted",
  "printf '#!/bin/sh\\nexit 0\\n' > fixture",
  "chmod 755 fixture",
  "ln -s fixture link",
].join("\n") + "\n";

function manifest() {
  return Object.fromEntries(readdirSync(scope).sort().map((name) => {
    const path = join(scope, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return [name, { kind: "symlink", target: readlinkSync(path) }];
    if (!stat.isFile()) return [name, { kind: "unexpected type", mode: stat.mode }];
    return [name, file(readFileSync(path, "utf8"), stat.mode & 0o777)];
  }));
}

async function command(args: string[]) {
  const child = Bun.spawn([resolve(binary!), "--json", ...args], {
    env: { ...process.env, HOME: home, NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(45_000),
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  equal(code, 0, `${args[0]} failed: ${stdout}\n${stderr}`);
  return JSON.parse(stdout);
}

try {
  mkdirSync(scope, { mode: 0o700 });
  for (const [name, node] of Object.entries(before)) writeFileSync(join(scope, name), node.bytes, { mode: node.mode });
  deepStrictEqual(manifest(), before);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(script) });
  try {
    const expectedBackend = host === "macos" ? "macos-heuristic" : "linux-strace";
    const systemRoots = host === "macos" ? ["/opt/homebrew/bin", "/usr/local/bin"] : ["/usr/bin", "/usr/local/bin", "/etc/profile.d"];
    const weaker = host === "macos" || process.env.TRET_ACCEPTANCE_STRICT !== "1";
    const result = await command([
      "install", "--yes", "--name", "fixture", "--backup", "--observe", scope,
      ...systemRoots.flatMap((root) => ["--observe-exclude", root]),
      ...(weaker ? ["--allow-weaker-capture"] : []), `http://127.0.0.1:${server.port}/install.sh`,
    ]);
    const backend = result.capture?.backend;
    if (host === "macos" || !weaker) equal(backend, expectedBackend);
    else if (backend !== "linux-heuristic") equal(backend, expectedBackend);
    deepStrictEqual(manifest(), installed);

    writeFileSync(join(scope, "runtime"), "later user work\n", { mode: 0o600 });
    for (const [name, action] of [["fixture", "remove"], ["link", "remove"], ["config", "restore"], ["deleted", "restore"]])
      await command(["approve", "fixture", join(scope, name!), `--${action}`, "--yes"]);
    const cleanup = await command(["uninstall", "fixture", "--approved-only", "--yes"]);
    deepStrictEqual(cleanup.removed.sort(), ["fixture", "link"].map((name) => join(scope, name)));
    deepStrictEqual(cleanup.restored.sort(), ["config", "deleted"].map((name) => join(scope, name)));
    deepStrictEqual(manifest(), { ...before, runtime: file("later user work\n") });
    console.log(JSON.stringify({ scenario: "artifact-filesystem-roundtrip", backend, removed: cleanup.removed,
      restored: cleanup.restored, retained: ["sentinel", "runtime"], elapsedMs: Math.round(performance.now() - started) }));
  } finally {
    server.stop(true);
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
