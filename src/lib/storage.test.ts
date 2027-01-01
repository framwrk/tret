import { expect, test } from "bun:test";
import type { RecordV3 } from "../types";
import { referencedBlobs } from "./storage";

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
      backend: "linux-fanotify",
      completeness: "complete",
      segments: [{ kind: "install", startedAt: "2026-10-09T00:00:00.000Z" }],
    },
    privilege: "user",
    caseSensitive: true,
    owned: [{ path: "/home/.local/bin/mytool", kind: "file", installedHash: "b".repeat(64) }],
    mutated: [{ path: "/home/.zshrc", beforeHash: "c".repeat(64), installedHash: "d".repeat(64), beforeBlob: "blob-1" }],
    deleted: [{ path: "/home/.old", beforeHash: "e".repeat(64), beforeBlob: "blob-2" }],
    ...overrides,
  };
}

test("referencedBlobs collects before-image addresses from mutations and deletions", () => {
  const other = record({ id: "rec-2", mutated: [], deleted: [{ path: "/home/.other", beforeBlob: "blob-3" }] });
  expect(referencedBlobs([record(), other]).sort()).toEqual(["blob-1", "blob-2", "blob-3"]);
});
