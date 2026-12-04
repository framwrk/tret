import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export type ManualCleanup = { path: string; reason: "privileged-path" | "unverifiable-path" | "service-state-unknown" };

export function observationRootAccess(path: string): "readable" | "missing" | "unverifiable" {
  try {
    const node = statSync(path);
    accessSync(path, constants.R_OK | (node.isDirectory() ? constants.X_OK : 0));
    return "readable";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unverifiable";
  }
}

function covers(root: string, path: string): boolean {
  return path === root || path.startsWith(root + "/");
}

export function manualCleanupChecks(paths: string[], home: string | undefined, privilegedRecord: boolean): ManualCleanup[] {
  const serviceRoots = process.platform === "darwin"
    ? ["/Library/LaunchAgents", "/Library/LaunchDaemons", ...(home ? [join(home, "Library/LaunchAgents")] : [])]
    : ["/etc/systemd/system", "/etc/systemd/user", "/usr/lib/systemd/system", "/usr/lib/systemd/user",
      ...(home ? [join(home, ".config/systemd/user"), join(home, ".local/share/systemd/user")] : [])];
  const checks: ManualCleanup[] = [];
  for (const path of new Set(paths)) {
    if (serviceRoots.some((root) => covers(root, path))) checks.push({ path, reason: "service-state-unknown" });
    if (!privilegedRecord && home && covers(home, path)) continue;
    if (process.getuid?.() === 0) continue;
    try {
      if (lstatSync(path).uid === 0) checks.push({ path, reason: "privileged-path" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        checks.push({ path, reason: "unverifiable-path" });
      } else if (privilegedRecord && observationRootAccess(dirname(path)) === "unverifiable") {
        checks.push({ path, reason: "unverifiable-path" });
      }
    }
  }
  return checks;
}
