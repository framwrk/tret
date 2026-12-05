import { deletedRestoreSource, mutatedRestoreSource, restoreSourceOf } from "./restore-source";
import { describe, expect, test } from "bun:test";
import type { RecordV3 } from "../types";
import { isV3Record } from "./records";

const HASH = "a".repeat(64);

describe("restore sources", () => {
  test("parse only complete, unambiguous persisted combinations", () => {
    expect(restoreSourceOf({ beforeBlob: HASH, mode: 0o640 })).toEqual({ kind: "file", blob: HASH, mode: 0o640 });
    expect(restoreSourceOf({ beforeKind: "symlink", linkTarget: "../x" })).toEqual({ kind: "symlink", target: "../x" });
    expect(restoreSourceOf({ beforeKind: "directory", mode: 0o750 })).toEqual({ kind: "directory", mode: 0o750 });
    expect(restoreSourceOf({ beforeKind: "mode", mode: 0o700 })).toEqual({ kind: "mode", mode: 0o700 });
    for (const malformed of [
      {},
      { beforeBlob: "not-a-hash" },
      { beforeBlob: HASH, mode: 0o4755 },
      { beforeBlob: HASH, linkTarget: "x" },
      { beforeKind: "symlink" as const },
      { beforeKind: "symlink" as const, linkTarget: "x", mode: 0o777 },
      { beforeKind: "symlink" as const, linkTarget: "x\0y" },
      { beforeKind: "directory" as const },
      { beforeKind: "directory" as const, mode: 0o750, beforeBlob: HASH },
      { beforeKind: "mode" as const, mode: 0o2755 },
    ])
      expect(restoreSourceOf(malformed)).toBeUndefined();
  });

  test("modes the owner could not read back stay detect-only", () => {
    expect(deletedRestoreSource({ path: "/a", kind: "directory", mode: 0o300 })).toBeUndefined();
    expect(deletedRestoreSource({ path: "/a", kind: "directory", mode: 0o500 })).toEqual({ kind: "directory", mode: 0o500 });
    expect(deletedRestoreSource({ path: "/a", beforeBlob: HASH, mode: 0o200 })).toBeUndefined();
    expect(deletedRestoreSource({ path: "/a", beforeBlob: HASH, mode: 0o400 })).toEqual({ kind: "file", blob: HASH, mode: 0o400 });
    expect(mutatedRestoreSource({ path: "/a", kind: "directory", mode: 0, installedKind: "directory" })).toBeUndefined();
    expect(mutatedRestoreSource({ path: "/a", beforeHash: HASH, installedHash: HASH, mode: 0o000 })).toBeUndefined();
    expect(mutatedRestoreSource({ path: "/a", beforeBlob: HASH, beforeHash: HASH, mode: 0o244 })).toBeUndefined();
  });

  test("derive sources from record entries without inventing missing facts", () => {
    expect(deletedRestoreSource({ path: "/a", kind: "symlink" })).toBeUndefined();
    expect(deletedRestoreSource({ path: "/a", kind: "directory" })).toBeUndefined();
    expect(deletedRestoreSource({ path: "/a", beforeHash: HASH })).toBeUndefined();
    expect(mutatedRestoreSource({ path: "/a", mode: 0o644, beforeHash: HASH })).toBeUndefined();
    expect(mutatedRestoreSource({ path: "/a", kind: "directory", mode: 0o755 })).toEqual({ kind: "directory", mode: 0o755 });
    expect(mutatedRestoreSource({ path: "/a", kind: "directory", mode: 0o755, installedKind: "directory" })).toEqual({ kind: "mode", mode: 0o755 });
    expect(mutatedRestoreSource({ path: "/a", mode: 0o644, beforeHash: HASH, installedHash: HASH, installedKind: "symlink" })).toBeUndefined();
  });

  test("record validation rejects content fields on non-file before-states", () => {
    const record = (deleted: unknown[], mutated: unknown[] = []): unknown => ({
      id: "r", name: "r", source: "install", url: "https://example.com", installedAt: "2026-12-04", executable: "/x",
      scriptSha256: HASH, privilege: "user", caseSensitive: true, owned: [], mutated, deleted,
      capture: { backend: "fake", completeness: "complete", segments: [{ kind: "install", startedAt: "2026-12-04" }] },
    } satisfies Partial<Record<keyof RecordV3, unknown>>);
    expect(isV3Record(record([{ path: "/a", kind: "symlink", linkTarget: "b" }]))).toBe(true);
    expect(isV3Record(record([{ path: "/a", kind: "directory", mode: 0o755 }]))).toBe(true);
    expect(isV3Record(record([{ path: "/a", kind: "symlink", linkTarget: "b", beforeBlob: HASH }]))).toBe(false);
    expect(isV3Record(record([{ path: "/a", kind: "file" }]))).toBe(false);
    expect(isV3Record(record([{ path: "/a", linkTarget: "b" }]))).toBe(false);
    expect(isV3Record(record([], [{ path: "/a", installedKind: "symlink", installedLinkTarget: "b", installedHash: HASH }]))).toBe(false);
    expect(isV3Record(record([], [{ path: "/a", installedKind: "directory", installedLinkTarget: "b" }]))).toBe(false);
  });
});
