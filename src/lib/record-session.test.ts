import { EXIT_AMBIGUOUS, EXIT_ERROR, EXIT_NOT_FOUND } from "../constants";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { FileStorage } from "./store";
import type { RecordV3 } from "../types";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { withRecord } from "./record-session";

const TRET = join(import.meta.dir, "..", "..", "index.ts");
const homes: string[] = [];

afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true });
});

function makeStore(options: { lockTimeoutMs?: number } = {}): FileStorage {
  const homeDir = mkdtempSync(join(tmpdir(), "tret-record-session-"));
  homes.push(homeDir);
  return new FileStorage({ homeDir, ...options });
}

function record(id: string, name: string): RecordV3 {
  return {
    id,
    name,
    source: "install",
    url: "https://example.com/install.sh",
    installedAt: "2026-10-09T00:00:00.000Z",
    executable: "",
    scriptSha256: "a".repeat(64),
    capture: {
      backend: "fixture",
      completeness: "complete",
      segments: [{ kind: "install", startedAt: "2026-10-09T00:00:00.000Z" }],
    },
    privilege: "user",
    caseSensitive: true,
    owned: [],
    mutated: [],
    deleted: [],
  };
}

function corrupt(storage: FileStorage): void {
  mkdirSync(join(storage.homeDir, ".tret"), { recursive: true });
  writeFileSync(storage.recordsPath, "not json");
}

/** Runs one opening that must refuse, and reports the exit status it asked for. */
async function refusal(open: () => Promise<void>): Promise<number | undefined> {
  const exit = spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(open()).rejects.toThrow(/^exit \d$/);
    return exit.mock.calls[0]?.[0] as number | undefined;
  } finally {
    exit.mockRestore();
    quiet.mockRestore();
  }
}

const mustNotRun = async () => {
  throw new Error("the command body ran without a record");
};

describe("withRecord", () => {
  test("hands over the record under a lease that nested store work reuses, then releases it", async () => {
    const storage = makeStore({ lockTimeoutMs: 25 });
    await storage.saveRecord(record("rec-1", "alpha"));
    await storage.saveRecord(record("rec-2", "beta"));
    let ran = 0;

    await withRecord("probe", "beta", async (session) => {
      ran++;
      expect(session.storage).toBe(storage);
      expect(session.record.id).toBe("rec-2");
      expect(session.records.map((entry) => entry.id)).toEqual(["rec-1", "rec-2"]);
      expect(storage.inOperation).toBe(true);
      // A second store on the same home stands in for `update` calling `install`.
      const nested = new FileStorage({ homeDir: storage.homeDir, lockTimeoutMs: 25 });
      await withRecord("nested", "rec-1", async () => void ran++, { storage: nested });
      expect(storage.inOperation).toBe(true);
    }, { storage });

    expect(ran).toBe(2);
    expect(storage.inOperation).toBe(false);
  });

  test("releases the lease and passes the error on when the body fails", async () => {
    const storage = makeStore();
    await storage.saveRecord(record("rec-1", "alpha"));
    await expect(withRecord("probe", "alpha", async () => { throw new Error("body failed"); }, { storage })).rejects.toThrow("body failed");
    expect(storage.inOperation).toBe(false);
    await storage.saveRecord(record("rec-2", "beta"));
  });

  test("a read-only session takes no lease and leaves the store untouched", async () => {
    const storage = makeStore();
    corrupt(storage);
    writeFileSync(storage.recordsPath, JSON.stringify({ version: 3, records: [record("rec-1", "alpha")] }));
    const before = readFileSync(storage.recordsPath, "utf8");
    let inOperation: boolean | undefined;
    await withRecord("probe", "alpha", async () => { inOperation = storage.inOperation; }, { storage, readOnly: true });
    expect(inOperation).toBe(false);
    expect(existsSync(join(storage.homeDir, ".tret", "operation.lock"))).toBe(false);
    expect(readFileSync(storage.recordsPath, "utf8")).toBe(before);
  });

  test("ends the command without running the body when no single record is available", async () => {
    const storage = makeStore();
    await storage.saveRecord(record("rec-1", "dup"));
    await storage.saveRecord(record("rec-2", "dup"));
    expect(await refusal(() => withRecord("probe", "dup", mustNotRun, { storage }))).toBe(EXIT_AMBIGUOUS);
    expect(await refusal(() => withRecord("probe", "ghost", mustNotRun, { storage }))).toBe(EXIT_NOT_FOUND);
    corrupt(storage);
    expect(await refusal(() => withRecord("probe", "dup", mustNotRun, { storage }))).toBe(EXIT_ERROR);
  });

  test("a command can answer for a missing record, or leave the standard refusal in place", async () => {
    const storage = makeStore();
    await storage.saveRecord(record("rec-1", "dup"));
    await storage.saveRecord(record("rec-2", "dup"));
    const reasons: string[] = [];
    const unselected = (reason: string) => {
      reasons.push(reason);
      return reason === "not-found";
    };
    await withRecord("probe", "ghost", mustNotRun, { storage, unselected });
    expect(await refusal(() => withRecord("probe", "dup", mustNotRun, { storage, unselected }))).toBe(EXIT_AMBIGUOUS);
    expect(reasons).toEqual(["not-found", "ambiguous"]);
  });
});

describe.each([
  ["approve", ["approve", "dup", "/y", "--remove", "--yes"]],
  ["forget", ["forget", "dup"]],
  ["inspect", ["inspect", "dup"]],
  ["trace", ["trace", "dup", "--yes"]],
  ["unclaim", ["unclaim", "dup", "/y"]],
  ["uninstall", ["uninstall", "dup", "--yes"]],
  ["uninstall", ["uninstall", "dup", "--dry-run"]],
  ["update", ["update", "dup", "--yes"]],
])("%s opening (%j)", (command, args) => {
  test("refuses corrupt, missing and ambiguous records with its own code", async () => {
    const storage = makeStore();
    const run = async () => {
      const proc = Bun.spawn([process.execPath, TRET, ...args, "--json"], {
        env: { ...process.env, HOME: storage.homeDir },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return { code, json: JSON.parse(stdout) as unknown };
    };

    corrupt(storage);
    expect(await run()).toMatchObject({
      code: EXIT_ERROR,
      json: { ok: false, error: { code: `${command}-records`, message: expect.stringContaining("could not read the install records: corrupt records file") } },
    });
    expect(readFileSync(storage.recordsPath, "utf8")).toBe("not json");

    rmSync(storage.recordsPath);
    expect(await run()).toEqual({
      code: EXIT_NOT_FOUND,
      json: { ok: false, error: { code: `${command}-not-found`, message: "no tracked install matches dup" } },
    });

    await storage.saveRecord(record("rec-1", "dup"));
    await storage.saveRecord(record("rec-2", "dup"));
    expect(await run()).toEqual({
      code: EXIT_AMBIGUOUS,
      json: { ok: false, error: { code: `${command}-ambiguous`, message: "2 tracked installs are named dup; select one by record id" } },
    });
  }, 20_000);
});

test.each([
  { args: ["--yes"], leased: true },
  { args: ["--dry-run"], leased: false },
])("uninstall $args points at receipts when no record remains", async ({ args, leased }) => {
  const storage = makeStore();
  const id = await storage.withOperation(async () => {
    const operation = storage.operations.begin("uninstall", [record("rec-1", "gone")]);
    return storage.operations.checkpoint(operation, { stage: "completed" }).id;
  });
  rmSync(join(storage.homeDir, ".tret", "operation.lock"));
  const proc = Bun.spawn([process.execPath, TRET, "uninstall", "gone", ...args, "--json"], {
    env: { ...process.env, HOME: storage.homeDir },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect({ code, json: JSON.parse(stdout) }).toEqual({
    code: 5,
    json: { ok: false, error: { code: "uninstall-evidence-only", message: `only recovery evidence remains; inspect gone or run tret recover ${id}` } },
  });
  expect(existsSync(join(storage.homeDir, ".tret", "operation.lock"))).toBe(leased);
});
