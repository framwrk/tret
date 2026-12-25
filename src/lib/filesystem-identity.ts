import { dirname, isAbsolute } from "node:path";
import { lstatSync, readlinkSync, statSync } from "node:fs";

/** One signature per path component; null means the component was missing. */
export type FilesystemIdentity = Record<string, string | null>;

/**
 * Bind a path to its object and ancestors, including stable platform symlinks such as /var.
 * This detects substitutions between capture/planning/apply; it does not close the remaining
 * path-based syscall race. Missing components are explicit; unreadable ancestors fail closed.
 */
export function filesystemIdentity(path: string): FilesystemIdentity | undefined {
  if (!isAbsolute(path)) return undefined;
  const components: FilesystemIdentity = {};
  let current = path;
  try {
    for (;;) {
      let node;
      try {
        node = lstatSync(current, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        components[current] = null;
      }
      if (node !== undefined) {
        const target = node.isSymbolicLink() ? readlinkSync(current) : undefined;
        // A dangling ancestor cannot safely be traversed. Keep its resolution failure distinct
        // from a missing directory, rather than letting mkdir during restore follow it.
        const resolved = node.isSymbolicLink() && current !== path ? statSync(current, { bigint: true }) : node;
        components[current] = JSON.stringify([String(node.dev), String(node.ino), String(node.mode & 0o170000n), target, String(resolved.dev), String(resolved.ino)]);
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return components;
  } catch {
    return undefined;
  }
}

/** Compare exactly; a component that appeared, disappeared or changed is a different identity. */
export function sameFilesystemIdentity(
  expected: FilesystemIdentity | undefined,
  actual: FilesystemIdentity | undefined,
): boolean {
  if (expected === undefined || actual === undefined) return expected === actual;
  return (
    Object.keys(expected).length === Object.keys(actual).length &&
    Object.entries(expected).every(([path, identity]) => identity === actual[path])
  );
}
