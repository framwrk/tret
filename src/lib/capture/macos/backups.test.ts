import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { MacosHeuristicCaptureBackend } from "./backend";
import { hashBytes } from "./scoped";
import { join } from "node:path";
import { normalizeJournal } from "../../journal/normalize";
import { readBoundedContent } from "../content";
import { tmpdir } from "node:os";

// Criterion 3 at the capture layer: with backups enabled the macOS fallback reads pre-existing
// content at window start, and normalization claims a restorable before-image only for bytes it
// actually holds. An over-limit or unreadable file stays a detect-only mutation (D2).

describe("macOS heuristic before-image capture (D2)", () => {
  test("captures in-limit content and skips over-limit or unreadable files", async () => {
    const root = mkdtempSync(join(tmpdir(), "tret-before-image-"));
    try {
      const scope = join(root, "scope");
      mkdirSync(scope, { recursive: true });
      const small = join(scope, "small.conf");
      const big = join(scope, "big.conf");
      const secret = join(scope, "secret.conf");
      const atLimit = join(scope, "at-limit.conf");
      writeFileSync(small, "small-v1\n");
      writeFileSync(big, "b".repeat(2048));
      writeFileSync(secret, "secret-v1\n");
      writeFileSync(atLimit, "0123456789");

      const backups = { enabled: true, sizeLimitBytes: 10 };
      const backend = new MacosHeuristicCaptureBackend({
        // Simulate a file the process cannot read, so no before-image can be captured for it.
        read: async (path) => (path === secret ? undefined : readBoundedContent(path)),
      });
      const session = await backend.start({ pid: process.pid, privilege: "user", roots: [scope], backups });

      // Overwrite both configs with new sizes, then delete the unreadable one.
      writeFileSync(small, "small-v2-longer\n");
      writeFileSync(big, "c".repeat(4096));
      unlinkSync(secret);
      const journal = await session.stop();

      const encoder = new TextEncoder();
      const images = journal.beforeImages ?? new Map<string, Uint8Array>();
      expect(images.get(hashBytes(encoder.encode("small-v1\n")))).toEqual(encoder.encode("small-v1\n"));
      expect(images.get(hashBytes(encoder.encode("0123456789")))).toEqual(encoder.encode("0123456789"));
      expect(images.has(hashBytes(encoder.encode("b".repeat(2048))))).toBe(false);
      expect(images.has(hashBytes(encoder.encode("secret-v1\n")))).toBe(false);

      const effects = normalizeJournal({
        journal,
        backups,
        caseSensitive: true,
        availableBeforeImages: new Set(images.keys()),
      });
      expect(effects.mutated.find((entry) => entry.path === small)?.beforeBlob).toBeDefined();
      expect(effects.mutated.find((entry) => entry.path === big)?.beforeBlob).toBeUndefined();
      expect(effects.deleted.find((entry) => entry.path === secret)?.beforeBlob).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("captures nothing when backups are left off", async () => {
    const root = mkdtempSync(join(tmpdir(), "tret-before-image-off-"));
    try {
      const scope = join(root, "scope");
      mkdirSync(scope, { recursive: true });
      writeFileSync(join(scope, "config"), "v1\n");

      const backend = new MacosHeuristicCaptureBackend();
      const session = await backend.start({ pid: process.pid, privilege: "user", roots: [scope] });
      writeFileSync(join(scope, "config"), "v2-longer\n");
      const journal = await session.stop();

      expect(journal.beforeImages).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test.each([false, true])("same-stamp changes are detected only with start and end hashes (backups %s)", async (enabled) => {
  const root = mkdtempSync(join(tmpdir(), "tret-same-stamp-"));
  try {
    const path = join(root, "file");
    const transient = join(root, "transient");
    writeFileSync(path, "old");
    utimesSync(path, 1700000000, 1700000000);
    const before = statSync(path);
    const backend = new MacosHeuristicCaptureBackend();
    const session = await backend.start({ pid: process.pid, privilege: "user", roots: [root], backups: { enabled, sizeLimitBytes: 1024 } });
    writeFileSync(path, "new");
    writeFileSync(transient, "was present between snapshots");
    unlinkSync(transient);
    utimesSync(path, 1700000000, 1700000000);
    const after = statSync(path);
    expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);
    const journal = await session.stop();
    expect(journal.completeness).toBe("heuristic");
    expect(journal.events).toHaveLength(enabled ? 1 : 0);
    if (enabled) {
      expect(journal.events[0]).toMatchObject({ type: "write", path });
      expect(journal.events[0]?.pid).toBeUndefined();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
