import { type OwnedPath, type OwnedRecord, collapseOwned, collapsePathLines, recordedKindNeedsAttention, summarizeKinds } from "./owned-tree";
import { describe, expect, test } from "bun:test";
import type { OwnedKind } from "../types";

function owned(path: string, kind: OwnedKind = "file"): OwnedPath {
  return { path, kind };
}

function directory(path: string): OwnedPath {
  return owned(path, "directory");
}

function record(entries: OwnedPath[], overrides: Partial<OwnedRecord<OwnedPath>> = {}): OwnedRecord<OwnedPath> {
  return { owned: entries, mutated: [], deleted: [], caseSensitive: true, ...overrides };
}

describe("collapseOwned", () => {
  test("folds a pi-shaped tree into one root and keeps the outside symlink on its own line", () => {
    const entries = [
      owned("/h/.local/bin/pi", "symlink"),
      directory("/h/.pi"),
      directory("/h/.pi/agent"),
      directory("/h/.pi/agent/sessions"),
      owned("/h/.pi/agent/sessions/one.jsonl"),
      owned("/h/.pi/agent/sessions/two.jsonl"),
      owned("/h/.pi/config.json"),
    ];

    const groups = collapseOwned(entries, record(entries));

    expect(groups.map((group) => group.kind)).toEqual(["single", "root"]);
    expect(groups[0]).toEqual({ kind: "single", entry: entries[0]! });
    const root = groups[1]!;
    if (root.kind !== "root") throw new Error("expected a root group");
    expect(root.root.path).toBe("/h/.pi");
    expect(root.rootEntry).toEqual(entries[1]!);
    expect(root.members.map((entry) => entry.path)).toEqual(entries.slice(2).map((entry) => entry.path));
    expect(summarizeKinds(root.members)).toBe("3 files, 2 directories");
  });

  test("keeps a file whose parent directory is not owned as its own line", () => {
    const entries = [owned("/h/.local/bin/pi")];
    expect(collapseOwned(entries, record(entries))).toEqual([{ kind: "single", entry: entries[0]! }]);
  });

  test("a gap in ownership blocks the outer directory while a deeper contiguous one still collapses", () => {
    const entries = [
      directory("/h/p"),
      owned("/h/p/f"),
      directory("/h/p/a/b"),
      owned("/h/p/a/b/one"),
      owned("/h/p/a/b/two"),
    ];
    // `/h/p/a` is not owned, so `/h/p` is not contiguous; `/h/p/a/b` still is.
    const groups = collapseOwned(entries, record(entries));

    expect(groups.map((group) => group.kind)).toEqual(["single", "single", "root"]);
    expect(groups[0]!.kind === "single" && groups[0]!.entry.path).toBe("/h/p");
    const root = groups[2]!;
    if (root.kind !== "root") throw new Error("expected a root group");
    expect(root.root.path).toBe("/h/p/a/b");
  });

  test("a mutated or deleted path inside a directory blocks it and its owned ancestors", () => {
    const entries = [directory("/h/m"), directory("/h/m/sub"), owned("/h/m/sub/one"), owned("/h/m/sub/two")];
    const target = record(entries, { mutated: [{ path: "/h/m/other" }] });

    // `/h/m` cannot collapse, but its unaffected child `/h/m/sub` still can.
    expect(collapseOwned(entries, target).map((group) => group.kind)).toEqual(["single", "root"]);
    expect(collapseOwned(entries, record(entries, { deleted: [{ path: "/h/m/gone" }] })).map((group) => group.kind)).toEqual([
      "single",
      "root",
    ]);
  });

  test("a symlink is never a root, and an owned descendant breaks its ancestors' contiguity", () => {
    const entries = [
      directory("/h/root"),
      owned("/h/root/link", "symlink"),
      owned("/h/root/link/one"),
      owned("/h/root/link/two"),
    ];
    const groups = collapseOwned(entries, record(entries));
    expect(groups.every((group) => group.kind === "single")).toBe(true);
  });

  test("a root that needs attention is not collapsed, and its child directory can still collapse", () => {
    const entries = [directory("/h/r"), directory("/h/r/sub"), owned("/h/r/sub/one"), owned("/h/r/sub/two")];
    const needsAttention = (entry: OwnedPath) => ({ attention: entry.path === "/h/r" });

    const groups = collapseOwned(entries, record(entries), needsAttention);

    expect(groups.map((group) => group.kind)).toEqual(["single", "root"]);
    const root = groups[1]!;
    if (root.kind !== "root") throw new Error("expected a root group");
    expect(root.root.path).toBe("/h/r/sub");
  });

  test("a directory with only one owned descendant is not collapsed", () => {
    const entries = [directory("/h/one"), owned("/h/one/file")];
    expect(collapseOwned(entries, record(entries)).map((group) => group.kind)).toEqual(["single", "single"]);
  });

  test("a sibling path sharing a prefix is not treated as nested", () => {
    const entries = [directory("/a/b"), owned("/a/b/one"), owned("/a/b/two"), owned("/a/bc/x")];
    const groups = collapseOwned(entries, record(entries));

    expect(groups.map((group) => group.kind)).toEqual(["root", "single"]);
    const root = groups[0]!;
    if (root.kind !== "root") throw new Error("expected a root group");
    expect(root.members.map((entry) => entry.path)).toEqual(["/a/b/one", "/a/b/two"]);
    expect(groups[1]!.kind === "single" && groups[1]!.entry.path).toBe("/a/bc/x");
  });

  test("case-insensitive records compare a mutated path in lowercase", () => {
    const entries = [directory("/A/B"), owned("/A/B/one"), owned("/A/B/two")];
    const mutated = [{ path: "/a/b/one" }];

    expect(collapseOwned(entries, record(entries, { mutated })).map((group) => group.kind)).toEqual(["root"]);
    expect(
      collapseOwned(entries, record(entries, { mutated, caseSensitive: false })).map((group) => group.kind),
    ).toEqual(["single", "single", "single"]);
  });

  test("caches attention per entry so case aliases do not share a status", () => {
    const entries = [
      directory("/h/.pi"),
      owned("/h/.pi/A"),
      owned("/h/.pi/a", "unknown"),
      owned("/h/.pi/B"),
    ];
    const groups = collapseOwned(
      entries,
      record(entries, { caseSensitive: false }),
      recordedKindNeedsAttention,
    );

    expect(groups).toHaveLength(1);
    const root = groups[0]!;
    if (root.kind !== "root") throw new Error("expected a root group");
    expect(root.members.map((entry) => entry.path)).toEqual(["/h/.pi/A", "/h/.pi/B"]);
    expect(root.attention.map((member) => member.entry.path)).toEqual(["/h/.pi/a"]);
  });

  test("lists an attention member under its root instead of folding it away", () => {
    const entries = [directory("/h/r"), owned("/h/r/one"), owned("/h/r/two"), owned("/h/r/three")];
    const groups = collapseOwned(entries, record(entries), (entry) =>
      entry.path === "/h/r/three" ? { attention: true, conflict: "shared-owner" } : { attention: false },
    );

    expect(groups).toHaveLength(1);
    const root = groups[0]!;
    if (root.kind !== "root") throw new Error("expected a root group");
    expect(root.members.map((entry) => entry.path)).toEqual(["/h/r/one", "/h/r/two"]);
    expect(root.attention).toEqual([{ entry: entries[3]!, conflict: "shared-owner" }]);
  });

  test("does not collapse a root when every descendant needs attention", () => {
    const entries = [directory("/h/r"), owned("/h/r/one"), owned("/h/r/two")];
    const groups = collapseOwned(entries, record(entries), (entry) => ({ attention: entry.path !== "/h/r" }));

    expect(groups.map((group) => group.kind)).toEqual(["single", "single", "single"]);
  });

  test("groups a broad tree near the node limit well under a second", () => {
    const entries: OwnedPath[] = [directory("/r")];
    for (let index = 0; index < 16_000; index++) {
      entries.push(directory(`/r/d${index}`), owned(`/r/d${index}/one`), owned(`/r/d${index}/two`));
    }

    const started = performance.now();
    const groups = collapseOwned(entries, record(entries));
    const elapsed = performance.now() - started;

    expect(entries).toHaveLength(48_001);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.kind).toBe("root");
    expect(elapsed).toBeLessThan(2_000);
  });
});

describe("collapsePathLines", () => {
  const tree = [
    owned("/h/.local/bin/pi", "symlink"),
    directory("/h/.pi"),
    directory("/h/.pi/lib"),
    owned("/h/.pi/lib/a"),
    owned("/h/.pi/lib/b"),
    owned("/h/.pi/config"),
  ];

  test("folds routine lines into the directory line and keeps the rest listed beneath it", () => {
    const lines = collapsePathLines(
      [
        { path: "/h/.pi/lib/a", line: "would remove /h/.pi/lib/a", fold: "would remove" },
        { path: "/h/.pi/lib/b", line: "conflict /h/.pi/lib/b (modified)" },
        { path: "/h/.pi/lib", line: "conflict /h/.pi/lib (not-empty)", fold: "not-empty" },
        { path: "/h/.pi/config", line: "conflict /h/.pi/config (unapproved)", fold: "unapproved" },
        { path: "/h/.pi", line: "conflict /h/.pi (not-empty)", fold: "not-empty" },
        { path: "/h/.local/bin/pi", line: "would remove /h/.local/bin/pi", fold: "would remove" },
      ],
      record(tree),
      "add --all to list them",
    );

    expect(lines).toEqual([
      "conflict /h/.pi (not-empty); 3 more paths inside: 1 would remove, 1 not-empty, 1 unapproved",
      "\tconflict /h/.pi/lib/b (modified)",
      "would remove /h/.local/bin/pi",
      "3 paths collapsed under 1 directory; add --all to list them",
    ]);
  });

  test("never folds under a directory that has no line of its own", () => {
    const lines = collapsePathLines(
      [
        { path: "/h/.pi/lib/a", line: "removed /h/.pi/lib/a", fold: "removed" },
        { path: "/h/.pi/lib/b", line: "removed /h/.pi/lib/b", fold: "removed" },
        { path: "/h/.pi/lib", line: "failed /h/.pi/lib (busy)" },
      ],
      record(tree),
      "hint",
    );

    expect(lines).toEqual(["removed /h/.pi/lib/a", "removed /h/.pi/lib/b", "failed /h/.pi/lib (busy)"]);
  });
});
