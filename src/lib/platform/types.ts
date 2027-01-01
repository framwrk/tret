import type { AbsolutePath } from "../../types";

/** Operating-system identifier used by records, artifacts, and platform lookup. */
export type PlatformId = "darwin" | "linux";

/** One shell config file (or directory) an uninstall may clean. */
export type ShellConfigEntry = {
  /** Shell that reads this file. */
  shell: "zsh" | "bash" | "sh" | "fish";
  /** Whether `path` is relative to `$HOME` or absolute. */
  scope: "home" | "absolute";
  /** Home-relative path (when `scope` is "home") or an absolute path (scope "absolute"). */
  path: AbsolutePath;
  /** Files are edited in place; directories hold per-shell snippets handled by later phases. */
  kind: "file" | "directory";
};

/** What one filesystem case probe could prove (D10); `unknown` falls back to the platform default. */
export type CaseDetection = "sensitive" | "insensitive" | "unknown";

/**
 * Filesystem case behavior for one platform (D10). The platform provides a default; the real
 * answer is probed per mount at install time and stored on the record. `detect` returns
 * "unknown" when a probe cannot run, so callers fall back to `defaultCaseSensitive`.
 */
export type CaseBehavior = {
  /** Value assumed when a mount cannot be probed (the last-resort default). */
  defaultCaseSensitive: boolean;
  /** Read-only probe of the filesystem holding `path`; see `detectCaseBehavior`. */
  detect: (path: AbsolutePath) => CaseDetection;
};

/**
 * Every OS-specific decision behind one seam (plan section 8). The core reads paths, guards,
 * shell configs, and case behavior from here so adding a platform is
 * one table plus one capture backend, not edits scattered across commands.
 */
export interface Platform {
  id: PlatformId;
  /** Absolute roots outside `$HOME` included in a scoped capture/snapshot (the old `SNAPSHOT_ROOTS`). */
  scopeRoots: AbsolutePath[];
  /**
   * Whether a scoped capture also observes `$HOME` itself, bounded by the shared skip rules
   * (`EXCLUDED_PATHS`, `EXCLUDED_DIR_NAMES`, `EXCLUDED_DIR_NAME_PATTERN`). Both platform tables set
   * this so an installer's top-level dotfiles/dot-directories outside the fixed tool roots
   * (`~/.claude.json`, `~/.toolrc`, `~/.pi/`) are captured rather than missed.
   */
  captureHomeRoot?: boolean;
  /** Home-relative tool directories searched by `tret find` (the old `SEARCH_DIRS_IN_HOME`). */
  searchRootsInHome: AbsolutePath[];
  /**
   * Home-relative roots a scoped capture observes (D3). Kept separate from `searchRootsInHome`:
   * `tret find` searches broadly to adopt a tool's files, while capture observes only install
   * surfaces and drops roots that churn without an installer (see the macOS table).
   */
  captureRootsInHome: AbsolutePath[];
  /** Absolute directories searched by `tret find` (the old `SNAPSHOT_ROOTS`). */
  searchRootsAbsolute: AbsolutePath[];
  /** Absolute directories uninstall refuses to delete whole (the old `SHARED_ABSOLUTE`). */
  sharedAbsolute: AbsolutePath[];
  /** Home-relative directories uninstall refuses to delete whole (the old `SHARED_IN_HOME`). */
  sharedInHome: AbsolutePath[];
  /** Shell config files uninstall cleans (the old `RC_FILES`), now per-OS and per-shell. */
  shellConfigs: ShellConfigEntry[];
  /** Default filesystem case behavior (D10). */
  case: CaseBehavior;
}
