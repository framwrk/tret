import { EXIT_BLOCKED, EXIT_ERROR } from "../constants";
import { afterEach, describe, expect, test } from "bun:test";
import { currentPlatform, installObservationRoots } from "../lib/platform";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { FileStorage } from "../lib/store";
import type { RecordV3 } from "../types";
import { VerifiedUninstallPlanner } from "../lib/uninstall-planner";
import { join } from "node:path";
import { tmpdir } from "node:os";

const TRET = join(import.meta.dir, "../../index.ts");
const ID = "11111111-1111-4111-8111-111111111111";
const TRUNCATED = '{"version":2,"id":"';
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "tret-damaged-receipts-"));
  homes.push(home);
  const store = new FileStorage({ homeDir: home });
  const directory = store.operations.directory;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  async function run(args: string[], preload?: string) {
    const child = Bun.spawn([process.execPath, ...(preload ? ["--preload", preload] : []), TRET, "--json", ...args], {
      env: { ...process.env, HOME: home },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderr).not.toMatch(/^\s+at .+:\d+/m);
    return { code, json: JSON.parse(stdout) as unknown };
  }
  return { home, store, directory, run };
}
type Fixture = ReturnType<typeof fixture>;

/** Every operations file by name, to prove a refusal rewrote, moved and added nothing. */
function evidence({ directory }: Fixture): Record<string, string> {
  return Object.fromEntries(readdirSync(directory).sort().map((name) => [name, readFileSync(join(directory, name), "base64")]));
}

function refusal(code: string, path: string) {
  return { ok: false, error: { code, message: expect.stringMatching(new RegExp(`${RegExp.escape(path)}.*reconcile it manually`)) } };
}

/** A completed receipt large enough to be stored in chunks. */
async function chunkedReceipt({ store, directory }: Fixture): Promise<{ id: string; chunk: string }> {
  const id = await store.withOperation(async () => {
    const operation = store.operations.checkpoint(store.operations.begin("metadata"), {
      baseline: Array.from({ length: 400 }, (_, i) => ({ path: `/scope/${i}/${"x".repeat(900)}`, kind: "file" as const })),
    });
    return store.operations.checkpoint(operation, { stage: "completed" }).id;
  });
  const manifest = JSON.parse(readFileSync(join(directory, `${id}.json`), "utf8"));
  return { id, chunk: join(directory, `${id}.${manifest.parts[0].hash}.part`) };
}

/** Each writes one kind of damage and returns the file a refusal must name, and the receipt it blocks. */
const damages: Record<string, (f: Fixture) => Promise<{ path: string; id?: string }>> = {
  "a truncated receipt": async (f) => {
    const path = join(f.directory, `${ID}.json`);
    writeFileSync(path, TRUNCATED);
    return { path, id: ID };
  },
  "a receipt that fails validation": async (f) => {
    const path = join(f.directory, `${ID}.json`);
    writeFileSync(path, '{"version":999}');
    return { path, id: ID };
  },
  "a stray file": async (f) => {
    const path = join(f.directory, "stray.txt");
    writeFileSync(path, "notes");
    return { path };
  },
  "a missing chunk": async (f) => {
    const { id, chunk } = await chunkedReceipt(f);
    rmSync(chunk);
    return { path: chunk, id };
  },
  "an altered chunk": async (f) => {
    const { id, chunk } = await chunkedReceipt(f);
    writeFileSync(chunk, "altered");
    return { path: chunk, id };
  },
};

describe.each(Object.keys(damages))("%s", (name) => {
  test("blocks every command that needs receipts, in one shape, and stays as it was", async () => {
    const f = fixture();
    const { path } = await damages[name]!(f);
    const before = evidence(f);
    for (const args of [
      ["install", "http://127.0.0.1:9/install.sh", "--yes"],
      ["uninstall", "demo", "--yes"],
      ["uninstall", "demo", "--dry-run"],
      ["unclaim", "demo", "/y"],
      ["trace", "demo", "--yes"],
      ["update", "demo", "--yes"],
      ["approve", "demo", "/y", "--remove", "--yes"],
      ["forget", "demo"],
      ["find", "sh"],
      ["inspect", "demo"],
    ])
      expect({ args, ...(await f.run(args)) }).toEqual({ args, code: EXIT_BLOCKED, json: refusal("operation-damaged", path) });
    expect((await f.run(["list"])).code).toBe(0);
    expect(evidence(f)).toEqual(before);
  }, 60_000);

  test("is named by recover, which cannot clear it", async () => {
    const f = fixture();
    const { path, id } = await damages[name]!(f);
    const before = evidence(f);
    const selected = id ? [["recover", id], ...["--resume", "--discard", "--purge"].map((action) => ["recover", id, action, "--yes"])] : [];
    for (const args of [["recover"], ...selected])
      expect({ args, ...(await f.run(args)) }).toEqual({ args, code: EXIT_BLOCKED, json: refusal("recover-blocked", path) });
    expect(evidence(f)).toEqual(before);
  }, 60_000);
});

test("inspect refuses for a tracked tool too, and removing the damaged file by hand unblocks it", async () => {
  const f = fixture();
  await f.store.saveRecord(toolRecord(f.home, []));
  const { path } = await damages["a truncated receipt"]!(f);
  expect(await f.run(["inspect", "tool"])).toEqual({ code: EXIT_BLOCKED, json: refusal("operation-damaged", path) });
  rmSync(path);
  expect((await f.run(["inspect", "tool"])).code).toBe(0);
}, 20_000);

test("a stray directory keeps its retention refusal, also in a preview", async () => {
  const f = fixture();
  const path = join(f.directory, "stray");
  mkdirSync(path);
  for (const mode of ["--yes", "--dry-run"])
    expect(await f.run(["uninstall", "demo", mode])).toEqual({
      code: EXIT_BLOCKED,
      json: { ok: false, error: { code: "recovery-retention", message: expect.stringContaining(`unsupported evidence entry: ${path}`) } },
    });
}, 20_000);

test("another receipt's damage does not stop an exact id from being inspected, discarded and purged", async () => {
  const f = fixture();
  const { id } = await chunkedReceipt(f);
  const { path } = await damages["a truncated receipt"]!(f);
  for (const args of [[], ["--discard", "--yes"], ["--purge", "--yes"]]) expect((await f.run(["recover", id, ...args])).code).toBe(0);
  expect(readdirSync(f.directory)).toEqual([`${ID}.json`]);
  expect(readFileSync(path, "utf8")).toBe(TRUNCATED);
}, 20_000);

test("damage left by a running installer is a partial failure, not an untouched refusal", async () => {
  const f = fixture();
  const path = join(f.directory, `${ID}.json`);
  const exclude = installObservationRoots(currentPlatform(), { home: f.home }).flatMap((root) => ["--observe-exclude", root]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(`#!/bin/sh\nprintf ran > "$HOME/executed"\nprintf '%s' '${TRUNCATED}' > "$HOME/.tret/operations/${ID}.json"\n`),
  });
  try {
    const result = await f.run([
      "install", `http://127.0.0.1:${server.port}/install.sh`, "--yes", "--allow-weaker-capture", "--no-capture",
      ...exclude, "--observe", join(f.home, "scope"),
    ]);
    expect(result).toEqual({ code: EXIT_ERROR, json: refusal("operation-damaged-partial", path) });
    expect(readFileSync(join(f.home, "executed"), "utf8")).toBe("ran");
    expect(readFileSync(path, "utf8")).toBe(TRUNCATED);
    rmSync(path);
    expect(f.store.operations.list()).toMatchObject([{ kind: "install", stage: "running" }]);
  } finally {
    server.stop(true);
  }
}, 20_000);

function toolRecord(home: string, owned: RecordV3["owned"]): RecordV3 {
  return {
    id: "tool",
    name: "tool",
    executable: join(home, "tool"),
    source: "install",
    url: "https://example.com/install.sh",
    installedAt: "2026-11-15",
    scriptSha256: "a".repeat(64),
    privilege: "user",
    caseSensitive: true,
    capture: { backend: "fixture", completeness: "complete", segments: [{ kind: "install", startedAt: "2026-11-15", endedAt: "2026-11-15" }] },
    owned,
    mutated: [],
    deleted: [],
  };
}

async function approvedTool(f: Fixture): Promise<string> {
  const file = join(f.home, "tool");
  writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
  const installedHash = new Bun.CryptoHasher("sha256").update("#!/bin/sh\n").digest("hex");
  await f.store.saveRecord(toolRecord(f.home, [{ path: file, kind: "file", installedHash }]));
  expect((await f.run(["approve", "tool", file, "--remove", "--yes"])).code).toBe(0);
  return file;
}

/** Damages the log just before the first checkpoint for which `when` (an expression over `change`) holds. */
function damageDuring(f: Fixture, when: string): { preload: string; path: string } {
  const preload = join(f.home, "damage.ts");
  const path = join(f.directory, `${ID}.json`);
  writeFileSync(preload, `
    import { OperationLog } from ${JSON.stringify(join(import.meta.dir, "../lib/operation-log.ts"))};
    import { writeFileSync } from "node:fs";
    const checkpoint = OperationLog.prototype.checkpoint;
    OperationLog.prototype.checkpoint = function (operation, change) {
      if (${when}) writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(TRUNCATED)});
      return checkpoint.call(this, operation, change);
    };
  `);
  return { preload, path };
}
const STEP_FINISHED = 'Object.values(change.application?.native ?? {}).some((receipt) => receipt.step === "finished")';

test.each([
  ["a native step", STEP_FINISHED],
  ["an action outcome", "change.application?.outcomes.length > 0"],
])("damage found at %s during cleanup is a partial failure", async (_, when) => {
  const f = fixture();
  const file = await approvedTool(f);
  const { preload, path } = damageDuring(f, when);
  expect(await f.run(["uninstall", "tool", "--yes"], preload)).toEqual({ code: EXIT_ERROR, json: refusal("operation-damaged-partial", path) });
  expect(existsSync(file)).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(TRUNCATED);
  // The advice works: once the damaged file is gone, the interrupted cleanup can be finished.
  rmSync(path);
  const [operation] = f.store.operations.list();
  expect(operation?.stage).toBe("applying");
  expect((await f.run(["recover", operation!.id, "--resume", "--yes"])).code).toBe(0);
  expect(await f.store.loadRecords()).toEqual([]);
}, 20_000);

test("damage before cleanup begins is still an untouched refusal", async () => {
  const f = fixture();
  const file = await approvedTool(f);
  const { preload, path } = damageDuring(f, 'change.stage === "applying"');
  expect(await f.run(["uninstall", "tool", "--yes"], preload)).toEqual({ code: EXIT_BLOCKED, json: refusal("operation-damaged", path) });
  expect(existsSync(file)).toBe(true);
  expect(await f.store.loadRecords()).toHaveLength(1);
}, 20_000);

test("an uninstall that already dropped its record reports later damage as partial", async () => {
  const f = fixture();
  await f.store.saveRecord(toolRecord(f.home, []));
  const { preload, path } = damageDuring(f, 'change.stage === "completed"');
  expect(await f.run(["uninstall", "tool", "--yes"], preload)).toEqual({ code: EXIT_ERROR, json: refusal("operation-damaged-partial", path) });
  expect(await f.store.loadRecords()).toEqual([]);
}, 20_000);

test("damage found after a resumed cleanup step is partial and keeps the staging location", async () => {
  const f = fixture();
  const file = await approvedTool(f);
  const id = await f.store.withOperation(async () => {
    const current = (await f.store.loadRecords())[0]!;
    const plan = await new VerifiedUninstallPlanner().plan(current, { otherRecords: [current], getBlob: (blob) => f.store.getBlob(blob) });
    const operation = f.store.operations.begin("uninstall", [current]);
    return f.store.operations.checkpoint(operation, { stage: "applying", application: { plan, outcomes: [], nextAction: 0 } }).id;
  });
  const { preload, path } = damageDuring(f, STEP_FINISHED);
  const result = await f.run(["recover", id, "--resume", "--yes"], preload);
  expect(result).toEqual({ code: EXIT_ERROR, json: refusal("operation-damaged-partial", path) });
  expect(JSON.stringify(result.json)).toContain("recovery staging: ");
  expect(existsSync(file)).toBe(false);
}, 20_000);
