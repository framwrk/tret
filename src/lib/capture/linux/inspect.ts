import type { AbsolutePath, OwnedKind } from "../../../types";
import { type BeforeImage, discardStagedBeforeImages, hashBoundedContent, privateCaptureRoot, readBackupContent, stageBackupContent } from "../content";
import { CaptureBudget, CaptureBudgetError } from "../budget";
import { basename, dirname, join } from "node:path";
import { linuxObservationExcluded, normalizeAbsolutePath } from "./paths";
import { lstat, opendir, readlink } from "node:fs/promises";
import type { BackupPolicy } from "../normalize";
import type { BlobId } from "../../storage";
import type { CaptureBaselineEntry } from "../backend";
import type { ContentReadOptions } from "../content";
import { createHash } from "node:crypto";
import { isExcludedDirName } from "../../../constants";
import { nativeRealpath } from "../../native-filesystem";
import { privateStateFilter } from "../self-state";
import { scanPresence } from "../scan-coverage";

/**
 * The before/after metadata `reconstruct.ts` needs for one path. It mirrors the journal metadata
 * union (`FileMetadata`/`DirectoryMetadata`/`SymlinkMetadata`) plus `missing`, and is produced by an
 * injectable `FsInspector` so the pipeline can be tested without touching a real filesystem.
 */
export type NodeInfo =
  | { kind: "file"; hash?: string; size?: number; mode?: number; mtimeMs?: number }
  | { kind: "directory"; mode?: number }
  | { kind: "symlink"; target: AbsolutePath; mode?: number }
  | { kind: "missing" }
  | { kind: "unknown"; reason: string };

export interface FsInspector {
  /**
   * Inspects `path` without following symlinks. `hash` is false when only existence/kind is needed
   * (a baseline pass), which avoids reading file contents.
   */
  inspect(path: AbsolutePath, options?: { hash?: boolean }): Promise<NodeInfo>;
  /**
   * Resolves `path` as far as it exists on disk: `realpath` of the deepest existing ancestor,
   * rejoined with a non-traversing missing tail. Unreadable/ambiguous parents throw. This is how the
   * capture pipeline checks that a traced path's parent does not leave the observe roots through a
   * symlinked component.
   */
  resolve(path: AbsolutePath): Promise<AbsolutePath>;
}

/** Reads the real filesystem; symlinks are reported by target and never followed. */
export class RealFsInspector implements FsInspector {
  private readonly maxHashBytes: number;
  private readonly budget: CaptureBudget;

  constructor(options: { maxHashBytes?: number; budget?: CaptureBudget } = {}) {
    this.budget = options.budget ?? new CaptureBudget();
    this.maxHashBytes = options.maxHashBytes ?? this.budget.limits.maxHashBytes;
  }

  async inspect(path: AbsolutePath, options: { hash?: boolean } = {}): Promise<NodeInfo> {
    let stats;
    try {
      stats = await lstat(path);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unknown", reason: String(error) };
    }

    const mode = stats.mode & 0o7777;
    if (stats.isSymbolicLink()) {
      try {
        return { kind: "symlink", target: await readlink(path), mode };
      } catch (error) {
        return { kind: "unknown", reason: String(error) };
      }
    }
    if (stats.isDirectory()) return { kind: "directory", mode };
    if (!stats.isFile()) return { kind: "unknown", reason: "unsupported node type" };

    const info: NodeInfo = { kind: "file", size: stats.size, mode, mtimeMs: stats.mtimeMs };
    if (options.hash !== false && stats.size <= this.maxHashBytes) {
      info.hash = await hashBoundedContent(path, { maxBytes: this.maxHashBytes, budget: this.budget });
    }
    return info;
  }

  /**
   * Walks up from `path` until an ancestor resolves, then rejoins the untouched tail. The tail has
   * no existing components; never collapse `..` across an unresolved component or a dangling link.
   */
  async resolve(path: AbsolutePath): Promise<AbsolutePath> {
    const tail: string[] = [];
    let candidate = path;
    for (;;) {
      try {
        const resolved = nativeRealpath(candidate);
        return finalizeResolved(tail.length === 0 ? resolved : join(resolved, ...tail), path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const name = basename(candidate);
        if (name === "." || name === "..") throw error;
        // ENOENT from realpath can mean a dangling symlink, not an absent component.
        const node = await lstat(candidate).catch((failure: NodeJS.ErrnoException) => {
          if (failure.code !== "ENOENT") throw failure;
          return undefined;
        });
        if (node) throw error;
        const parent = dirname(candidate);
        if (parent === candidate) throw error;
        tail.unshift(name);
        candidate = parent;
      }
    }
  }
}

/** Lexically normalizes a resolved path; the raw path is the fallback for an unnormalizable input. */
function finalizeResolved(resolved: string, raw: AbsolutePath): AbsolutePath {
  return normalizeAbsolutePath(resolved) ?? raw;
}

/** In-memory inspector for tests: pre-seed node metadata and symlinked-ancestor resolutions. */
export class FakeFsInspector implements FsInspector {
  private readonly nodes: Map<AbsolutePath, NodeInfo>;
  private readonly resolutions: Map<AbsolutePath, AbsolutePath>;

  constructor(nodes: Iterable<[AbsolutePath, NodeInfo]> = []) {
    this.nodes = new Map(nodes);
    this.resolutions = new Map();
  }

  set(path: AbsolutePath, info: NodeInfo): this {
    this.nodes.set(path, info);
    return this;
  }

  /** Seeds what `resolve` reports for a path or one of its ancestors (a symlink target). */
  setResolution(path: AbsolutePath, resolved: AbsolutePath): this {
    this.resolutions.set(path, resolved);
    return this;
  }

  async inspect(path: AbsolutePath): Promise<NodeInfo> {
    return this.nodes.get(path) ?? { kind: "missing" };
  }

  /** Resolves through the longest seeded ancestor; an unseeded path resolves to its normalized self. */
  async resolve(path: AbsolutePath): Promise<AbsolutePath> {
    const tail: string[] = [];
    let candidate = path;
    for (;;) {
      const resolved = this.resolutions.get(candidate);
      if (resolved !== undefined) {
        return normalizeAbsolutePath(join(resolved, ...tail)) ?? resolved;
      }
      const parent = dirname(candidate);
      if (parent === candidate) return normalizeAbsolutePath(path) ?? path;
      tail.unshift(basename(candidate));
      candidate = parent;
    }
  }
}

/**
 * A baseline of what existed before the install window: it tells a create from an overwrite and
 * describes a removed node. By default it is existence/kind only and reads no file content, so it
 * cannot become the global content diff the rewrite replaces. When backups are enabled (D2) the walk
 * also reads each eligible file once, so the pre-window hash/size/mode travel with the baseline and
 * `reconstruct.ts` can attach them as a mutation's or deletion's `before`.
 */
export interface Baseline {
  readonly diagnostics?: readonly string[];
  paths?(): Iterable<AbsolutePath>;
  state?(path: AbsolutePath): "present" | "absent" | "unknown";
  /** Whether the walk enumerated every descendant of this directory, with no unknown or excluded entry. */
  subtreeComplete?(path: AbsolutePath): boolean;
  /** Whether the path existed before the window started. */
  existed(path: AbsolutePath): boolean;
  /** The node kind known before the window, when the path existed. */
  kind(path: AbsolutePath): OwnedKind | undefined;
  /** The full pre-window node, when the baseline captured one (backups enabled); `missing` is never stored. */
  metadata(path: AbsolutePath): NodeInfo | undefined;
}

/** An in-memory baseline; `entries` maps absolute paths to a kind or to captured node metadata. */
export class MemoryBaseline implements Baseline {
  private readonly entries: Map<AbsolutePath, OwnedKind | NodeInfo>;
  private readonly absentRoots = new Set<string>();
  private readonly completed = new Set<string>();
  private readonly uncertain = new Set<string>();
  private readonly excluded = new Set<string>();
  readonly diagnostics: string[] = [];

  constructor(entries: Iterable<[AbsolutePath, OwnedKind]> = []) {
    this.entries = new Map(entries);
  }

  existed(path: AbsolutePath): boolean {
    return this.entries.has(path);
  }

  paths(): Iterable<AbsolutePath> {
    return this.entries.keys();
  }

  state(path: string): "present" | "absent" | "unknown" {
    return scanPresence(path, this.entries, { completeDirectories: this.completed, absentRoots: this.absentRoots, unknownPaths: this.uncertain, excludedPaths: this.excluded });
  }
  subtreeComplete(path: string): boolean {
    if (this.kind(path) !== "directory" || !this.completed.has(path) || this.uncertain.has(path)) return false;
    const prefix = path === "/" ? "/" : `${path}/`;
    const inside = (candidate: string) => candidate.startsWith(prefix);
    for (const candidate of [...this.uncertain, ...this.excluded]) if (inside(candidate)) return false;
    for (const [candidate, entry] of this.entries) {
      if (!inside(candidate)) continue;
      const kind = typeof entry === "string" ? entry : kindOf(entry);
      if (kind === "unknown" || (kind === "directory" && !this.completed.has(candidate))) return false;
    }
    return true;
  }
  missing(path: string): void { this.absentRoots.add(path); }
  exclude(path: string): void { this.excluded.add(path); }
  complete(path: string): void { this.completed.add(path); }
  unknown(path: string, reason: string): void {
    this.uncertain.add(path);
    if (this.diagnostics.length < 32) this.diagnostics.push(`${path}: ${reason}`);
  }

  kind(path: AbsolutePath): OwnedKind | undefined {
    const entry = this.entries.get(path);
    if (entry === undefined || entry === "unknown") return undefined;
    return typeof entry === "string" ? entry : kindOf(entry);
  }

  metadata(path: AbsolutePath): NodeInfo | undefined {
    const entry = this.entries.get(path);
    return entry === undefined || typeof entry === "string" ? undefined : entry;
  }

  set(path: AbsolutePath, kind: OwnedKind): void {
    this.entries.set(path, kind);
  }

  snapshot(): CaptureBaselineEntry[] {
    const nodes: CaptureBaselineEntry[] = [...this.entries].map(([path, entry]) => {
      const state = { presence: "present" as const, ...(this.kind(path) === "directory" ? { childrenComplete: this.completed.has(path) } : {}) };
      if (typeof entry === "string") return { path, kind: entry, ...state };
      return {
        path, kind: kindOf(entry), ...state,
        ...("mode" in entry && entry.mode !== undefined ? { mode: entry.mode } : {}),
        ...(entry.kind === "file" && entry.hash ? { hash: entry.hash } : {}),
        ...(entry.kind === "symlink" ? { linkTarget: entry.target } : {}),
      };
    });
    for (const path of this.absentRoots) if (!this.entries.has(path)) nodes.push({ path, kind: "unknown", presence: "absent" });
    for (const path of this.uncertain) if (!this.entries.has(path)) nodes.push({ path, kind: "unknown", presence: "unknown" });
    return nodes;
  }

  /** Records full pre-window metadata (only a backups-enabled walk does this). */
  setNode(path: AbsolutePath, info: Exclude<NodeInfo, { kind: "missing" }>): void {
    this.entries.set(path, info);
  }
}

/** Options for the pre-window baseline walk. */
export type BaselineOptions = {
  budget?: CaptureBudget;
  home?: string;
  /** Before-image policy (D2). File content is read only when this reports `enabled`. */
  backups?: BackupPolicy;
  /** Filesystem inspector; defaults to the real one. Tests inject fakes. */
  inspector?: FsInspector;
  /** Reads a file's bytes for a before-image; injected in tests. Defaults to the real filesystem. */
  read?: (path: AbsolutePath, options?: ContentReadOptions) => Promise<Uint8Array | undefined>;
  /** Private blob staging; when set and no reader is injected, before-images stream to disk. */
  staging?: AbsolutePath;
};

/** The baseline plus any before-image bytes the walk read for it. */
export type CapturedBaseline = {
  baseline: MemoryBaseline;
  /** Pre-window content keyed by its sha256 content address (the blob id); empty unless backups are enabled. */
  beforeImages: Map<BlobId, BeforeImage>;
};

/**
 * Walks the observe roots once and records which paths already existed. With backups off this is
 * existence-only — a `readdir` per directory and no file bytes read — so it cannot become the global
 * content diff the rewrite is replacing. When backups are enabled (D2), each eligible regular file is
 * also read once, for its before-image. Either way the walk is bounded by the roots the platform
 * hands in, and it skips the same churn directories the snapshot walk does (see `EXCLUDED_DIR_NAMES`)
 * and the home-relative `EXCLUDED_PATHS` list (`Documents`, `Downloads`, `.npm`, …), so a multi-GB
 * cache such as a runner's `/opt/hostedtoolcache` is recorded as one entry, never walked.
 * Overlapping roots share a visited-path set, so the same file is never read twice for backups.
 */
export async function captureBaseline(roots: AbsolutePath[], options: BaselineOptions = {}): Promise<CapturedBaseline> {
  const budget = options.budget ?? new CaptureBudget();
  budget.ensurePhase();
  const inspector = options.inspector ?? new RealFsInspector({ budget });
  const baseline = new MemoryBaseline();
  const beforeImages = new Map<BlobId, BeforeImage>();
  const visited = new Set<AbsolutePath>();
  const outsideScope = linuxObservationExcluded(roots, options.home);
  const privateState = privateStateFilter(options.home);
  const excluded = (path: string) => privateState(path) || outsideScope(path);
  const backups = options.backups;
  const backup: BackupCapture | undefined =
    backups?.enabled === true
      ? { sizeLimitBytes: backups.sizeLimitBytes, read: options.read, staging: options.staging, images: beforeImages, budget, privateState }
      : undefined;

  for (const root of [...new Set(roots)].sort((a, b) => b.length - a.length || a.localeCompare(b))) {
    if (visited.has(root)) continue;
    if (excluded(root) || privateCaptureRoot(root, privateState)) { baseline.exclude(root); continue; }
    budget.inspect(root);
    const info = await inspector.inspect(root, { hash: false });
    if (info.kind === "missing") { baseline.missing(root); continue; }
    if (info.kind === "unknown") { baseline.unknown(root, info.reason); continue; }
    if (info.kind === "file" && backup !== undefined) {
      visited.add(root);
      await recordFile(root, info, baseline, backup);
    } else if (info.kind === "symlink" || info.kind === "directory") {
      baseline.setNode(root, info);
    } else {
      baseline.set(root, kindOf(info));
    }
    if (info.kind === "directory") await walk(root, baseline, inspector, backup, visited, excluded, budget);
    else visited.add(root);
  }
  budget.check();
  for (const reason of baseline.diagnostics) budget.note(`baseline coverage unknown: ${reason}`);
  return { baseline, beforeImages };
}

/** What a backups-enabled walk uses to turn pre-existing files into before-images. */
type BackupCapture = {
  budget: CaptureBudget;
  sizeLimitBytes: number;
  read?: (path: AbsolutePath, options?: ContentReadOptions) => Promise<Uint8Array | undefined>;
  staging?: AbsolutePath;
  privateState: (path: string) => boolean;
  images: Map<BlobId, BeforeImage>;
};

async function walk(
  dir: AbsolutePath,
  baseline: MemoryBaseline,
  inspector: FsInspector,
  backup: BackupCapture | undefined,
  visited: Set<AbsolutePath>,
  excluded: (path: string) => boolean,
  budget: CaptureBudget,
  depth = 0,
): Promise<void> {
  budget.depth(depth);
  if (visited.has(dir)) return;
  visited.add(dir);

  let directory;
  try {
    directory = await opendir(dir, { bufferSize: 32 });
    for await (const entry of directory) {
    budget.check();
    const path = join(dir, entry.name);
    if (visited.has(path)) continue;
    if (excluded(path)) { baseline.exclude(path); continue; }
    budget.inspect(path);
    if (entry.isDirectory()) {
      // Permission bits let an empty removed directory be recreated; they are metadata, not content.
      const info = await inspector.inspect(path, { hash: false });
      // A directory replaced since readdir (for example by a link) is never descended or proven complete.
      if (info.kind !== "directory") {
        visited.add(path);
        baseline.unknown(path, "directory changed during enumeration");
        continue;
      }
      baseline.setNode(path, info);
      // Record excluded directories but never descend, so shared churn trees cost one entry and no
      // before-image reads. An explicit root nested below this directory can still be walked separately.
      if (!isExcludedDirName(entry.name)) {
        await walk(path, baseline, inspector, backup, visited, excluded, budget, depth + 1);
        if ((await inspector.inspect(path, { hash: false })).kind !== "directory")
          baseline.unknown(path, "directory changed during enumeration");
      } else visited.add(path);
    } else {
      visited.add(path);
      if (entry.isFile() && backup !== undefined) {
        await recordFile(path, await inspector.inspect(path, { hash: false }), baseline, backup);
        continue;
      }
      if (entry.isSymbolicLink()) {
        const link = await inspector.inspect(path, { hash: false });
        if (link.kind === "symlink") baseline.setNode(path, link);
        else baseline.unknown(path, "symlink changed or could not be read");
      } else if (entry.isFile()) baseline.set(path, "file");
      else baseline.unknown(path, "unsupported node type");
    }
    }
    baseline.complete(dir);
  } catch (error) {
    if (error instanceof CaptureBudgetError) throw error;
    baseline.unknown(dir, String(error));
  }
}

/**
 * Records one existing regular file. With backups enabled the file is read once: within the size
 * limit its bytes become a before-image under their sha256 content address, and the pre-window hash,
 * size, mode, and mtime travel in the baseline so a later overwrite or deletion can be restored. An
 * over-limit, unreadable, or sensitive file (key material, credential stores) stays kind-only: the
 * change is still recorded, just not restorable.
 */
async function recordFile(path: AbsolutePath, info: NodeInfo, baseline: MemoryBaseline, backup: BackupCapture): Promise<void> {
  if (
    info.kind !== "file" ||
    info.size === undefined ||
    info.size > backup.sizeLimitBytes
  ) {
    baseline.set(path, kindOf(info));
    return;
  }
  if (backup.staging !== undefined && backup.read === undefined) {
    const staged = await stageBackupContent(path, { budget: backup.budget, maxBytes: Math.min(backup.sizeLimitBytes, backup.budget.limits.maxBlobBytes) }, backup.staging, backup.privateState);
    if (staged === undefined || staged.size > backup.sizeLimitBytes || !backup.budget.tryConsume("hashBytes", staged.size)) {
      if (staged) discardStagedBeforeImages([staged]);
      baseline.set(path, "file");
      return;
    }
    if (backup.images.has(staged.id)) discardStagedBeforeImages([staged]);
    else backup.images.set(staged.id, staged);
    baseline.setNode(path, { kind: "file", hash: staged.id, size: info.size, mode: info.mode, mtimeMs: info.mtimeMs });
    return;
  }
  const used = backup.budget.used.backupBytes;
  const bytes = await readBackupContent(path, { budget: backup.budget, maxBytes: Math.min(backup.sizeLimitBytes, backup.budget.limits.maxBlobBytes) }, backup.privateState, backup.read);
  if (bytes === undefined || bytes.byteLength > backup.sizeLimitBytes) {
    baseline.set(path, "file");
    return;
  }
  if (used === backup.budget.used.backupBytes && !backup.budget.tryConsume("backupBytes", bytes.byteLength)) {
    baseline.set(path, "file"); return;
  }
  if (!backup.budget.tryConsume("hashBytes", bytes.byteLength)) { baseline.set(path, "file"); return; }
  const hash = createHash("sha256").update(bytes).digest("hex");
  backup.images.set(hash, bytes);
  baseline.setNode(path, { kind: "file", hash, size: info.size, mode: info.mode, mtimeMs: info.mtimeMs });
}

function kindOf(info: NodeInfo): OwnedKind {
  switch (info.kind) {
    case "file":
      return "file";
    case "directory":
      return "directory";
    case "symlink":
      return "symlink";
    case "missing":
    case "unknown":
      return "unknown";
  }
}
