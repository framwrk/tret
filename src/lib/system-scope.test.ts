import { expect, test } from "bun:test";
import { manualCleanupChecks, observationRootAccess } from "./system-scope";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("system checks distinguish an observed definition from active service state", () => {
  const home = mkdtempSync(join(tmpdir(), "tret-system-scope-"));
  try {
    const directory = join(home, process.platform === "darwin" ? "Library/LaunchAgents" : ".config/systemd/user");
    const path = join(directory, process.platform === "darwin" ? "fixture.plist" : "fixture.service");
    const unrelated = join(home, "ordinary");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path, "fixture definition");
    writeFileSync(unrelated, "leave intact");
    expect(observationRootAccess(path)).toBe("readable");
    expect(observationRootAccess(join(directory, "absent"))).toBe("missing");
    expect(manualCleanupChecks([path, unrelated, path], home, false)).toEqual([
      { path, reason: "service-state-unknown" },
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
