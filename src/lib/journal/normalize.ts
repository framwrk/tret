import type { AbsolutePath, DeletedEntry, MutatedEntry, OwnedEntry, OwnedKind } from "../../types";
import type { BackupPolicy, NormalizeInput, NormalizedEffects } from "../capture/normalize";
import type { DirectoryMetadata, FileMetadata, NodeMetadata, RenameEvent, SymlinkMetadata } from "../capture/events";
import { DiagnosticCollector } from "../capture/diagnostics";

/**
 * One filesystem node as normalization tracks it. Hashes and sizes are optional because a backend
 * can report a path it could not read (a heuristic fallback, an unreadable file, a bare rename).
 */
type NodeState = {
  kind: OwnedKind;
  hash?: string;
  size?: number;
  mode?: number;
  mtimeMs?: number;
  /** Symlink target, recorded rather than followed. */
  target?: AbsolutePath;
};

/** Accumulated state for one path across the journal; paths are keyed case-correctly (D10). */
type PathState = {
  /** Latest spelling of the path; preserved even when the key is case-folded. */
  path: AbsolutePath;
  /** `undefined` until pre-install existence is known; `null` means the path did not exist before. */
  initial: NodeState | null | undefined;
  /** State at the current point in the journal; `null` once the path is removed. */
  current: NodeState | null;
  /** Set when an install-created path is removed: a rename gives "rename", any other removal "delete". */
  removed?: "rename" | "delete";
  /** A change that carries no content hash (mode-only), tracked so it still reads as a mutation. */
  modeChanged: boolean;
  namespaceChanged?: boolean;
  finalSampled?: boolean;
};

/**
 * Pure conversion from an install journal to normalized effects (plan sections 1, 3, 4). It makes
 * no OS calls and reads no files: every hash and size comes from the events themselves.
 *
 * Rules the sequence is collapsed by:
 * - A created temporary file renamed over a destination leaves no source entry and is reported
 *   as a `temp-rename` diagnostic. A lone write cannot prove that the source was temporary.
 * - A path created and then removed before the install ends cancels out (`create-delete`).
 * - An overwrite or deletion keeps the prior hash, the prior permission bits, and — when backups
 *   allow and the bytes were actually captured — the prior content address as `beforeBlob`, only
 *   when the events carried them.
 * - A rename retains the source removal and destination's prior state. An unknown destination
 *   stays a mutation; the relationship is retained in a `rename` diagnostic.
 * - Content equality is decided by hash first; mtime/size are only a fast path used when no hash is
 *   available, so a hash change with an unchanged mtime is still a mutation and unchanged content
 *   with noisy metadata is not.
 */
export function normalizeJournal(input: NormalizeInput): NormalizedEffects {
  const { journal, backups, caseSensitive, availableBeforeImages } = input;
  const available = availableBeforeImages ?? EMPTY_BEFORE_IMAGES;
  const diagnostics = new DiagnosticCollector();
  const states = new Map<string, PathState>();
  const uncertainDirectories = new Set<string>();

  if (journal.completeness !== "complete") {
    diagnostics.push({
      code: "coverage",
      message: `capture completeness is ${journal.completeness}${journal.partialReason ? `: ${journal.partialReason}` : ""}`,
      paths: [],
    });
  }

  const keyFor = (path: AbsolutePath): string => (caseSensitive ? path : path.toLowerCase());

  const stateFor = (path: AbsolutePath): PathState => {
    const key = keyFor(path);
    const existing = states.get(key);
    if (existing) {
      existing.path = path;
      return existing;
    }
    const state: PathState = { path, initial: undefined, current: null, modeChanged: false };
    states.set(key, state);
    return state;
  };

  const handleRename = (event: RenameEvent): void => {
    const samePath = keyFor(event.from) === keyFor(event.to);
    if (event.from === event.to && event.semantics !== "uncertain") return;
    if (samePath && event.from !== event.to) {
      const path = event.inScope === "from" ? event.from : event.to;
      const state = stateFor(path);
      const after = event.inScope === "from" ? event.sourceAfter : event.after;
      state.initial = { kind: "unknown" };
      state.current = after === null ? null : after ? nodeFrom(after) : { kind: "unknown" };
      state.namespaceChanged = true;
      diagnostics.push({
        code: "unsupported",
        message: "case-only rename requires namespace reconciliation",
        paths: [event.from, event.to],
      });
      return;
    }
    if (event.semantics) {
      const uncertain = event.semantics === "uncertain";
      const update = (path: AbsolutePath, before: NodeMetadata | null | undefined, after: NodeMetadata | null | undefined) => {
        const state = stateFor(path);
        if (state.initial === undefined && before !== undefined) state.initial = before === null ? null : nodeFrom(before);
        if (uncertain) {
          if (state.initial == null) state.initial = { kind: "unknown" };
          state.namespaceChanged = true;
          // Subtree lineage is unavailable: keep known descendants as detect-only observations.
          uncertainDirectories.add(keyFor(path));
        }
        state.current = after === null ? null : after ? nodeFrom(after) : { kind: "unknown" };
      };
      if (event.inScope !== "to") update(event.from, event.before, event.sourceAfter);
      if (event.inScope !== "from") update(event.to, event.destinationBefore, event.after);
      diagnostics.push({ code: uncertain ? "unsupported" : "rename",
        message: uncertain ? "rename endpoints or subtree lineage are uncertain; no creation proof is inferred" : "two path names were exchanged",
        paths: [event.from, event.to] });
      return;
    }
    const from = stateFor(event.from);
    if (from.initial === undefined && event.before) from.initial = nodeFrom(event.before);
    const sourceNode = from.current ?? (event.before ? nodeFrom(event.before) : null);
    from.current = null;

    const to = stateFor(event.to);
    const destNode = event.after === null ? null : event.after ? nodeFrom(event.after) : sourceNode ?? { kind: "unknown" as const };
    if (to.initial === undefined && event.destinationBefore !== undefined) {
      to.initial = event.destinationBefore === null ? null : nodeFrom(event.destinationBefore);
    }
    if (to.initial === undefined) {
      diagnostics.push({ code: "unsupported", message: "rename destination prior state is unknown", paths: [event.to] });
    }
    to.current = destNode;
    // One explanation covers a directory move; its descendants move with it.
    if (event.subtree) {
      if (from.initial === null) from.removed = "rename";
      return;
    }
    if (from.initial === null) {
      from.removed = "rename";
      diagnostics.push({ code: "temp-rename", message: "a temporary path was renamed onto its destination", paths: [event.from, event.to] });
    } else {
      diagnostics.push({ code: "rename", message: "a path was renamed", paths: [event.from, event.to] });
    }
  };

  // The journal assigns `seq`; sorting defensively keeps normalization deterministic if a backend
  // ever hands events over out of order.
  const events = [...journal.events].sort((a, b) => a.seq - b.seq);
  for (const event of events) {
    switch (event.type) {
      case "observation": {
        const state = stateFor(event.path);
        state.initial = { kind: "unknown" };
        state.current = event.after === null ? null : nodeFrom(event.after);
        state.finalSampled = true;
        state.namespaceChanged = true;
        const messages = {
          "rename-descendant": "a directory move left a descendant to reconcile",
          "removal-reoccupied": "a path observed removed was present at the end of capture",
          "baseline-unknown": "the final object was observed without a known baseline",
        };
        diagnostics.push({ code: "unsupported", message: messages[event.reason], paths: [event.path] });
        break;
      }
      case "create": {
        const state = stateFor(event.path);
        if (state.initial === undefined) state.initial = null;
        state.current = nodeFrom(event.after);
        break;
      }
      case "mkdir": {
        const state = stateFor(event.path);
        if (state.initial === undefined) state.initial = null;
        state.current = directoryNode(event.after);
        break;
      }
      case "symlink": {
        const state = stateFor(event.path);
        if (state.initial === undefined) state.initial = null;
        state.current = symlinkNode(event.after);
        break;
      }
      case "write": {
        const state = stateFor(event.path);
        // A `before` is how a backend proves the file pre-existed; without one the path's prior
        // existence stays unknown until a rename or classification decides what to do with it.
        if (state.initial === undefined) {
          if (event.before) state.initial = fileNode(event.before);
        } else if (state.initial !== null && event.before) {
          // An earlier chmod may have proven existence with only the mode; the write's `before`
          // carries the rest (hash, size), so fold it in without overwriting what was seen first.
          state.initial = enrichInitial(state.initial, fileNode(event.before));
        }
        state.current = fileNode(event.after);
        break;
      }
      case "chmod": {
        const state = stateFor(event.path);
        // `undefined` or a prior node both mean the path was not created by this install.
        const existedBefore = state.initial !== null;
        const prior = event.before?.mode ?? state.current?.mode;
        const kind = event.nodeKind ?? "file";
        if (state.current) {
          state.current = { ...state.current, mode: event.after.mode };
        } else {
          // First sighting of the path: with the prior mode known it is the pre-install state;
          // without it, existence is still unproven and the mode stays unknown rather than
          // claiming the post-chmod mode was the original (which a restore would re-apply).
          if (state.initial === undefined) {
            state.initial = event.before?.mode === undefined ? { kind } : { kind, mode: event.before.mode };
          }
          state.current = { kind, mode: event.after.mode };
        }
        if (prior === undefined || prior !== event.after.mode) {
          state.modeChanged = true;
          if (existedBefore && event.before?.mode === undefined) {
            diagnostics.push({
              code: "unsupported",
              message: "a mode change was observed without the prior mode, so restore cannot put it back",
              paths: [event.path],
            });
          }
        }
        break;
      }
      case "unlink": {
        const state = stateFor(event.path);
        if (state.initial === undefined) {
          state.initial = nodeFrom(event.before);
        } else if (state.initial !== null) {
          state.initial = enrichInitial(state.initial, nodeFrom(event.before));
        }
        state.current = null;
        state.removed = "delete";
        break;
      }
      case "rmdir": {
        const state = stateFor(event.path);
        if (state.initial === undefined) {
          state.initial = state.current === null ? directoryNode(event.before) : null;
        }
        state.current = null;
        state.removed = "delete";
        break;
      }
      case "rename": {
        handleRename(event);
        break;
      }
    }
  }

  const owned: OwnedEntry[] = [];
  const mutated: MutatedEntry[] = [];
  const deleted: DeletedEntry[] = [];

  const sorted = [...states.values()].sort((a, b) => comparePaths(a.path, b.path));
  for (const state of sorted) {
    // Walk ancestors once per path, instead of scanning all states for each directory rename.
    const components = keyFor(state.path).split("/");
    let ancestor = "";
    for (let index = 1; index < components.length - 1; index++) {
      ancestor += "/" + components[index];
      if (uncertainDirectories.has(ancestor)) {
        state.initial = { kind: "unknown" };
        if (!state.finalSampled) state.current = { kind: "unknown" };
        state.namespaceChanged = true;
        break;
      }
    }
    if (state.current !== null) {
      if (state.initial === null) {
        owned.push(ownedEntry(state.path, state.current));
      } else if (state.initial === undefined) {
        // Present with no proof it pre-existed (a lone write); record a non-restorable mutation
        // rather than claim ownership of a path that may have existed before the install.
        mutated.push(mutatedEntry(state.path, undefined, state.current, backups, available));
      } else if (state.namespaceChanged || changedFrom(state.initial, state.current, state.modeChanged)) {
        mutated.push(mutatedEntry(state.path, state.initial, state.current, backups, available));
      }
    } else if (state.initial === null) {
      if (state.removed !== "rename") {
        diagnostics.push({
          code: "create-delete",
          message: "a path was created and then removed by the install",
          paths: [state.path],
        });
      }
    } else if (state.initial !== undefined) {
      deleted.push(deletedEntry(state.path, state.initial, backups, available));
    }
  }

  const notes = diagnostics.report();
  return { owned, mutated, deleted, diagnostics: notes.entries, ...(notes.omitted ? { diagnosticsOmitted: notes.omitted } : {}) };
}

/** Compares two absolute paths by code unit for a stable, locale-independent record order. */
function comparePaths(a: AbsolutePath, b: AbsolutePath): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function fileNode(meta: FileMetadata): NodeState {
  return { kind: "file", hash: meta.hash, size: meta.size, mode: meta.mode, mtimeMs: meta.mtimeMs };
}

function directoryNode(meta: DirectoryMetadata): NodeState {
  return { kind: "directory", mode: meta.mode };
}

function symlinkNode(meta: SymlinkMetadata): NodeState {
  return { kind: "symlink", target: meta.target, mode: meta.mode };
}

function nodeFrom(meta: NodeMetadata): NodeState {
  switch (meta.kind) {
    case "unknown":
      return { kind: "unknown" };
    case "file":
      return fileNode(meta);
    case "directory":
      return directoryNode(meta);
    case "symlink":
      return symlinkNode(meta);
  }
}

/**
 * Fills missing metadata on the pre-install state from a later event's `before`. What was seen
 * first always wins — a later event describes a state the install may already have touched — so a
 * mode observed by an earlier chmod survives, while a hash the chmod could not carry is adopted.
 */
function enrichInitial(initial: NodeState, before: NodeState): NodeState {
  if (initial.kind === "unknown") return initial;
  return {
    kind: initial.kind,
    hash: initial.hash ?? before.hash,
    size: initial.size ?? before.size,
    mode: initial.mode ?? before.mode,
    mtimeMs: initial.mtimeMs ?? before.mtimeMs,
    target: initial.target ?? before.target,
  };
}

/** Whether a surviving pre-existing path changed, by kind, content, or mode. */
function changedFrom(before: NodeState, after: NodeState, modeChanged: boolean): boolean {
  if (modeChanged || (before.mode !== undefined && after.mode !== undefined && before.mode !== after.mode)) return true;
  if (before.kind !== after.kind) return true;
  if (before.kind === "symlink") return before.target !== after.target;
  if (before.kind === "file") return !sameContent(before, after);
  return false;
}

/**
 * Content equality: hashes decide when both are known; otherwise mtime and size are a fast path
 * only. A missing hash on either side means equality cannot be proven, so the content counts as
 * changed (the caller records a mutation without claiming it is restorable).
 */
function sameContent(before: NodeState, after: NodeState): boolean {
  if (before.hash !== undefined && after.hash !== undefined) return before.hash === after.hash;
  if (before.hash !== undefined || after.hash !== undefined) return false;
  if (before.size === undefined || after.size === undefined) return false;
  if (before.size !== after.size) return false;
  if (before.mtimeMs !== undefined && after.mtimeMs !== undefined) return before.mtimeMs === after.mtimeMs;
  return false;
}

function ownedEntry(path: AbsolutePath, node: NodeState): OwnedEntry {
  const entry: OwnedEntry = { path, kind: node.kind };
  if (node.kind === "symlink") entry.linkTarget = node.target;
  if (node.hash !== undefined) entry.installedHash = node.hash;
  return entry;
}

function mutatedEntry(
  path: AbsolutePath,
  before: NodeState | undefined,
  after: NodeState,
  backups: BackupPolicy,
  available: ReadonlySet<string>,
): MutatedEntry {
  const entry: MutatedEntry = { path };
  if (before?.kind === "symlink" || before?.kind === "directory") Object.assign(entry, priorNode(before));
  else {
    if (before?.hash !== undefined) entry.beforeHash = before.hash;
    if (before?.mode !== undefined) entry.mode = before.mode;
    const blob = beforeImage(before, backups, available);
    if (blob !== undefined) entry.beforeBlob = blob;
  }
  if (after.kind === "symlink" || after.kind === "directory") {
    entry.installedKind = after.kind;
    if (after.kind === "symlink" && after.target) entry.installedLinkTarget = after.target;
  } else if (after.kind === "file" && after.hash !== undefined) entry.installedHash = after.hash;
  return entry;
}

/** A symlink keeps only its link text; a directory keeps only its permission bits. */
function priorNode(before: NodeState): Pick<DeletedEntry, "kind" | "linkTarget" | "mode"> {
  if (before.kind === "symlink") return { kind: "symlink", ...(before.target ? { linkTarget: before.target } : {}) };
  return { kind: "directory", ...(before.mode === undefined ? {} : { mode: before.mode }) };
}

function deletedEntry(
  path: AbsolutePath,
  before: NodeState,
  backups: BackupPolicy,
  available: ReadonlySet<string>,
): DeletedEntry {
  const entry: DeletedEntry = { path };
  if (before.kind === "symlink" || before.kind === "directory") return { ...entry, ...priorNode(before) };
  if (before.hash !== undefined) entry.beforeHash = before.hash;
  if (before.mode !== undefined) entry.mode = before.mode;
  const blob = beforeImage(before, backups, available);
  if (blob !== undefined) entry.beforeBlob = blob;
  return entry;
}

/**
 * The content address of a before-image, or undefined when it cannot be claimed restorable. The
 * blob id is the sha256 of the content, so a known in-limit hash doubles as its address; storage
 * owns the bytes and the uninstall planner refuses a `beforeBlob` whose blob is missing. A hash is
 * only claimed when the bytes were actually captured (`available`), so a record never points at a
 * blob `getBlob` cannot return.
 */
function beforeImage(before: NodeState | undefined, backups: BackupPolicy, available: ReadonlySet<string>): string | undefined {
  if (!backups.enabled || before === undefined) return undefined;
  if (before.hash === undefined || before.size === undefined) return undefined;
  if (before.size > backups.sizeLimitBytes) return undefined;
  if (!available.has(before.hash)) return undefined;
  return before.hash;
}

/** No captured before-images; the default when a caller supplies none. */
const EMPTY_BEFORE_IMAGES: ReadonlySet<string> = new Set();
