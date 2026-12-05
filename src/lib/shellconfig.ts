import type { AbsolutePath, RecordV3 } from "../types";
import { deletedRestoreSource, mutatedRestoreSource } from "./restore-source";
import { dirname, join, resolve } from "node:path";
import type { Platform } from "./platform";
import { canonicalCandidate } from "./cleanup-authority";
import { currentPlatform } from "./platform";
import { nativeRealpath } from "./native-filesystem";

/** Final-state names, markers and hashes cannot prove an installer added a shell line. */
export function unverifiedShellEdits(
  record: RecordV3,
  platform: Platform = currentPlatform(),
  home: AbsolutePath | undefined = Bun.env.HOME,
): AbsolutePath[] {
  if (!home) throw new Error("HOME is not set");
  const key = (path: string): string => {
    const absolute = resolve(path);
    return record.caseSensitive ? absolute : absolute.toLowerCase();
  };
  const configs = platform.shellConfigs.map((config) => {
    const path = config.scope === "home" ? join(home, config.path) : config.path;
    let canonical;
    try { canonical = nativeRealpath(path); } catch { canonical = canonicalCandidate(path); }
    return { kind: config.kind, match: new Set([key(path), key(canonical)]) };
  });
  const paths = [
    ...record.mutated.filter((entry) => mutatedRestoreSource(entry) === undefined),
    ...record.deleted.filter((entry) => deletedRestoreSource(entry) === undefined),
  ]
    .filter((entry) => {
      const spellings = [entry.path, canonicalCandidate(entry.path)];
      return configs.some(({ kind, match }) =>
        spellings.some((path) => match.has(key(kind === "file" ? path : dirname(path)))));
    })
    .map((entry) => entry.path);
  return [...new Set(paths)].sort();
}
