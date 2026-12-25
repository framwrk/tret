import type { AbsolutePath, DeletedEntry, EffectEvidence, MutatedEntry, OwnedEntry, OwnedKind, OwnershipConfidence, RecordV3 } from "../types";
import { type CleanupApproval, type CleanupSnapshot, cleanupSnapshot, protectedCleanupPath, sameApprovedSnapshot } from "./cleanup-authority";
import { type OwnedRecord, type PathLine, ROUTINE_CONFLICTS, collapsePathLines } from "./owned-tree";
import { type RestoreFields, deletedRestoreSource, mutatedRestoreSource, restoreFields } from "./restore-source";
import { lstatSync, readdirSync } from "node:fs";
import { ownershipConfidence, ownershipMarker, ownershipNote } from "./ownership";
import { FileStorage } from "./store";
import type { FilesystemIdentity } from "./filesystem-identity";
import type { ManualCleanup } from "./system-scope";
import type { Storage } from "./storage";
import { candidateEffects } from "./records-v4";
import { filesystemIdentity } from "./filesystem-identity";
import { join } from "node:path";
import { otherClaims } from "./claims";

/** Current on-disk state of one path, used to verify before removing or restoring it. */
export type UninstallVerification = {
  exists: boolean;
  kind?: OwnedKind;
  /** sha256 of the current content, when present and readable. */
  hash?: string;
  /** Symlink target read with `readlink`, never followed; only set when `kind` is "symlink". */
  linkTarget?: AbsolutePath;
  /** Numeric owner id, when the platform exposes one; drives sudo-aware planning (D8). */
  uid?: number;
  /** Object and ancestor identity; absent only for injected inspectors. */
  identity?: FilesystemIdentity;
  snapshot?: CleanupSnapshot;
};

/** Why a path is skipped without changing it. */
export type UninstallSkipReason = "absent" | "not-owned" | "already-empty" | "not-empty";

/** Why a path needs the user's attention instead of being changed. */
export type UninstallConflictReason =
  | "modified"
  | "shared-owner"
  | "diverged"
  | "changed-after-plan"
  | "unreadable"
  /** A fingerprinted path recorded before the rewrite (`kind: "unknown"`) or without a hash; never removed (D4). */
  | "unverified"
  | "unapproved"
  | "approval-changed"
  | "protected-root"
  | "missing-blob"
  | "restoration-unavailable"
  | "scope-unverified"
  /** An owned directory that still holds entries this record does not own; never recursively deleted. */
  | "not-empty";

/**
 * Why a recorded change is detect-only: the install altered a pre-existing path but captured no
 * before-image, so uninstall can report the change but never restore or reverse it (D2). These are
 * informational and never block a clean uninstall.
 */
export type UninstallDetectedKind = "mutated" | "deleted";

/**
 * One planned uninstall step: `conflict` is actionable (it blocks completion until resolved or
 * reconsidered in a new plan), while `detected` is informational (a non-restorable change that is
 * reported but never blocks). `remove`, `restore`, and `skip` round out the shapes the planner emits.
 */
export type UninstallAction =
  | { action: "remove"; path: AbsolutePath; kind: OwnedKind; plannedState: UninstallVerification; approval?: CleanupApproval }
  | ({
      action: "restore";
      path: AbsolutePath;
      /** Current node kind the restore replaces or changes in place. */
      kind: OwnedKind;
      /** Snapshot checked by the planner; the applier requires this exact state before writing. */
      plannedState: UninstallVerification;
      approval?: CleanupApproval;
    } & RestoreFields)
  | { action: "skip"; path: AbsolutePath; reason: UninstallSkipReason }
  | { action: "detected"; path: AbsolutePath; kind: UninstallDetectedKind }
  | { action: "conflict"; path: AbsolutePath; reason: UninstallConflictReason };

/** A conservative, side-effect-free uninstall plan; applying it lands in phase 7. */
export type UninstallPlan = {
  coverageGaps?: string[];
  manualChecks?: ManualCleanup[];
  scope?: "recorded-effects" | "approved-effects";
  retained?: Array<{ path: string; reason: string }>;
  force?: boolean;
  recordId: string;
  tool: string;
  actions: UninstallAction[];
  /**
   * How much the record's capture proves about the paths this plan may remove or restore (D11). Set
   * from `capture.completeness`, so a `remove`/`restore` on an `observed` record is labeled as not
   * proven to belong to the tool. It never changes what the planner allows; verification does that,
   * identically for both labels.
   */
  confidence: OwnershipConfidence;
  /** True when any action needs sudo for a root-owned entry (D8). */
  requiresSudo: boolean;
  /**
   * True when an actionable conflict blocks a fully clean uninstall. Detect-only (`detected`)
   * changes are reported but never set this: with backups off, a non-restorable mutation or
   * deletion must not keep a record alive forever (D2).
   */
  incomplete: boolean;
};

/** Inputs the planner verifies against before deciding anything. */
export type UninstallPlanContext = {
  getBlob?: Storage["getBlob"];
  home?: string;
  /** Other records that also claim paths, for shared-ownership detection (D4); paths are compared under each record's case behavior (D10). */
  otherRecords?: RecordV3[];
  /**
   * Explicit user force past known fingerprint mismatches. Shared claims and missing/unreadable
   * fingerprints still block, and force never overrides a later state change.
   */
  force?: boolean;
  /** Reads the current state of a path; defaults to disk once the planner is implemented. */
  inspect?: (path: AbsolutePath) => UninstallVerification;
  /** Lists a directory's direct children; defaults to disk. Used to prove an owned directory is empty. */
  list?: (path: AbsolutePath) => AbsolutePath[];
  /**
   * Managed-install roots whose whole subtree is delegated to a recursive removal (see
   * `src/lib/managed-install.ts`). The planner treats each as already gone, so an owned ancestor
   * directory that only held the root can still be planned for removal instead of being reported
   * `not-empty` against payload the record deliberately does not own.
   */
  delegatedRoots?: AbsolutePath[];
  /**
   * Treat a non-empty owned directory as a safe leftover instead of a `not-empty` conflict. Only
   * forced replacement sets this: the old tool's own files are removed, while another tool's or the
   * user's files keep the shared directory alive. The directory and its surviving contents are
   * never touched, and ordinary uninstall keeps the blocking `not-empty` conflict.
   */
  skipNonEmptyOwnedDirectories?: boolean;
};

/**
 * Plans an evidence-based uninstall from a record without touching disk (plan section 6). A
 * dry-run and the real uninstall share one plan, so they cannot diverge.
 */
export interface UninstallPlanner {
  plan(record: RecordV3, context?: UninstallPlanContext): Promise<UninstallPlan>;
}

/** Descriptor-based inspection streams regular content and never reads special nodes. */
export function inspectPath(path: AbsolutePath): UninstallVerification {
  const identity = filesystemIdentity(path);
  if (!identity) return { exists: true };
  try {
    const snapshot = cleanupSnapshot(path);
    const node = snapshot.node;
    if (!node) return { exists: false, identity, snapshot };
    return {
      exists: true, kind: node.kind === "unsupported" ? undefined : node.kind,
      uid: Number(node.uid), identity, snapshot,
      ...(snapshot.hash ? { hash: snapshot.hash } : {}),
      ...(snapshot.linkTarget !== undefined ? { linkTarget: snapshot.linkTarget } : {}),
    };
  } catch {
    try {
      const node = lstatSync(path);
      return { exists: true, uid: node.uid, identity,
        ...(node.isFile() ? { kind: "file" as const } : node.isDirectory() ? { kind: "directory" as const } : node.isSymbolicLink() ? { kind: "symlink" as const } : {}),
      };
    } catch (error) { return { exists: (error as NodeJS.ErrnoException).code !== "ENOENT", identity }; }
  }
}

/** Lists a directory's direct children by absolute path; a missing or unreadable directory is empty. */
export function listChildren(path: AbsolutePath): AbsolutePath[] {
  try {
    return readdirSync(path).map((name) => join(path, name));
  } catch {
    return [];
  }
}

/** The numeric owner id of the running process, or undefined where the platform does not expose one. */
function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/** Number of path segments, so a deeper entry is planned before the directory that holds it. */
function depth(path: AbsolutePath): number {
  return path.split("/").filter(Boolean).length;
}

/**
 * The real planner: it verifies every owned, mutated, and deleted path against current disk state
 * before emitting anything, keeps shared paths and, unless forced, diverged paths, removes
 * an owned directory only when this record's own removals leave it empty, and restores only from a
 * before-image that still matches the recorded installed state. Destructive actions retain the
 * inspected state so the applier can reject changes made after this plan. It never touches disk.
 */
export class VerifiedUninstallPlanner implements UninstallPlanner {
  constructor(
    private readonly inspect: (path: AbsolutePath) => UninstallVerification = inspectPath,
    private readonly list: (path: AbsolutePath) => AbsolutePath[] = listChildren,
    /** Trusted dependency seam for policy unit tests; command callers always use the default. */
    private readonly eligibility?: (record: RecordV3, section: EffectEvidence["section"], path: string, verification: UninstallVerification) => Promise<UninstallConflictReason | undefined>,
  ) {}

  async plan(record: RecordV3, context: UninstallPlanContext = {}): Promise<UninstallPlan> {
    const inspect = context.inspect ?? this.inspect;
    const list = context.list ?? this.list;
    const force = context.force ?? false;
    const skipNonEmptyOwnedDirectories = context.skipNonEmptyOwnedDirectories ?? false;
    const isShared = otherClaims(context.otherRecords ?? [], record, context.home).has;
    const actions: UninstallAction[] = [];
    const candidates = new Map<string, ReturnType<typeof candidateEffects>>();
    for (const candidate of candidateEffects(record)) {
      const key = `${candidate.section}\0${candidate.path}`;
      candidates.set(key, [...(candidates.get(key) ?? []), candidate]);
    }
    const evidence = new Map(record.evidence?.map((entry) => [entry.id, entry]));
    const beforeHashes = new Map([...record.mutated, ...record.deleted].map((entry) => [entry.path, entry.beforeHash]));
    const getBlob = context.getBlob ?? ((id: string) => new FileStorage({ homeDir: context.home }).getBlob(id));
    const checked = async (action: UninstallAction, section: EffectEvidence["section"], verification: UninstallVerification): Promise<UninstallAction> => {
      if (action.action !== "remove" && action.action !== "restore" && action.action !== "detected") return action;
      const matching = candidates.get(`${section}\0${action.path}`) ?? [];
      const decision = matching.length === 1 ? evidence.get(matching[0]!.id) : undefined;
      let reason: UninstallConflictReason | undefined;
      if (this.eligibility) reason = await this.eligibility(record, section, action.path, verification);
      else if (action.action === "detected") reason = "restoration-unavailable";
      else if (action.action === "restore" && action.mode !== undefined && (action.mode & 0o7000) !== 0) reason = "restoration-unavailable";
      else if (action.action === "restore" && action.beforeBlob !== undefined && beforeHashes.get(action.path) !== undefined && beforeHashes.get(action.path) !== action.beforeBlob) reason = "restoration-unavailable";
      else if (protectedCleanupPath(action.path, context.home)) reason = "protected-root";
      else if (decision?.authority !== "user-approved" || decision.approval.action !== action.action) reason = "unapproved";
      else if (!verification.snapshot || !sameApprovedSnapshot(decision.approval.current, verification.snapshot)) reason = "approval-changed";
      else if (action.action === "restore" && action.beforeBlob !== undefined) {
        try {
          const bytes = await getBlob(action.beforeBlob);
          if (!bytes || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== action.beforeBlob) reason = "missing-blob";
        } catch { reason = "missing-blob"; }
      }
      if (reason) return { action: "conflict", path: action.path, reason };
      return action.action !== "detected" && decision?.authority === "user-approved" ? { ...action, approval: decision.approval } : action;
    };
    // Paths the plan will leave absent: this plan's own removals plus any managed root whose whole
    // subtree is delegated to a recursive removal, so ancestors of a delegated root are not
    // mistaken for `not-empty` against payload the record never owned.
    const gone = new Set<AbsolutePath>(context.delegatedRoots ?? []);
    let requiresSudo = false;

    const sudoNeeded = (verification: UninstallVerification): boolean => {
      if (verification.uid === undefined) return record.privilege === "root";
      if (verification.uid === 0) return currentUid() !== 0;
      return false;
    };

    // Deepest first: a directory is planned only after every path that could empty it.
    const owned = record.owned.slice().sort((a, b) => depth(b.path) - depth(a.path));

    for (const entry of owned) {
      const verification = inspect(entry.path);

      if (!verification.exists) {
        actions.push({ action: "skip", path: entry.path, reason: "absent" });
        gone.add(entry.path);
        continue;
      }

      // Migrated v2 records stored paths without a kind or hash; ownership is unverifiable, so the
      // path is reported, never removed (contract: uninstall treats `unknown` as non-removable).
      if (entry.kind === "unknown") {
        actions.push({ action: "conflict", path: entry.path, reason: "unverified" });
        continue;
      }

      const shared = isShared(entry.path);
      if (shared) {
        actions.push({ action: "conflict", path: entry.path, reason: "shared-owner" });
        continue;
      }

      if (entry.kind === "directory") {
        this.planDirectory(
          entry,
          verification,
          list,
          gone,
          actions,
          skipNonEmptyOwnedDirectories,
          sudoNeeded,
          () => (requiresSudo = true),
        );
        const directoryAction = actions.pop()!;
        const authorized = await checked(directoryAction, "owned", verification);
        actions.push(authorized);
        if (authorized.action !== "remove") gone.delete(entry.path);
        continue;
      }

      if (entry.kind === "symlink") {
        const action = await checked(planSymlink(entry, verification, force), "owned", verification);
        actions.push(action);
        if (action.action === "remove") {
          gone.add(entry.path);
          if (sudoNeeded(verification)) requiresSudo = true;
        }
        continue;
      }

      const action = await checked(planFile(entry, verification, force), "owned", verification);
      actions.push(action);
      if (action.action === "remove") {
        gone.add(entry.path);
        if (sudoNeeded(verification)) requiresSudo = true;
      }
    }

    // Mutations restore only from a before-image that still matches the recorded installed state.
    // Without a before-image the change is detect-only: report it, never block on it (D2).
    for (const entry of record.mutated) {
      const verification = inspect(entry.path);
      const action = await checked(planMutation(entry, verification, isShared), "mutated", verification);
      actions.push(action);
      if (action.action === "restore" && sudoNeeded(verification)) requiresSudo = true;
    }

    // Deletions restore only while the path is still absent; a recreated path is the user's. A
    // deletion with no before-image is likewise detect-only.
    for (const entry of record.deleted) {
      const verification = inspect(entry.path);
      actions.push(await checked(planDeletion(entry, verification, isShared), "deleted", verification));
    }

    return {
      recordId: record.id,
      tool: record.name,
      actions,
      confidence: ownershipConfidence(record.capture.completeness),
      ...(force ? { force: true } : {}),
      requiresSudo,
      // Only actionable conflicts block; a `detected` (non-restorable) change never does.
      incomplete: actions.some((action) => action.action === "conflict"),
    };
  }

  /** Empties and removes an owned directory only when this plan's removals leave nothing behind. */
  private planDirectory(
    entry: OwnedEntry,
    verification: UninstallVerification,
    list: (path: AbsolutePath) => AbsolutePath[],
    gone: Set<AbsolutePath>,
    actions: UninstallAction[],
    skipNonEmptyOwnedDirectories: boolean,
    sudoNeeded: (verification: UninstallVerification) => boolean,
    markSudo: () => void,
  ): void {
    if (verification.kind !== "directory") {
      actions.push({ action: "conflict", path: entry.path, reason: "diverged" });
      return;
    }

    const remaining = list(entry.path).filter((child) => !gone.has(child));
    if (remaining.length > 0) {
      // User files (or another record's) survive. Forced replacement may leave the directory as a
      // non-blocking leftover, but it is never recursively deleted either way.
      actions.push(
        skipNonEmptyOwnedDirectories
          ? { action: "skip", path: entry.path, reason: "not-empty" }
          : { action: "conflict", path: entry.path, reason: "not-empty" },
      );
      return;
    }

    actions.push({ action: "remove", path: entry.path, kind: "directory", plannedState: snapshotState(verification) });
    gone.add(entry.path);
    if (sudoNeeded(verification)) markSudo();
  }
}

/** Plans one owned file: force may bypass a known mismatch, but never an unavailable fingerprint. */
function planFile(entry: OwnedEntry, verification: UninstallVerification, force: boolean): UninstallAction {
  if (verification.kind !== "file") {
    return { action: "conflict", path: entry.path, reason: "diverged" };
  }
  if (verification.hash === undefined || entry.installedHash === undefined) {
    return { action: "conflict", path: entry.path, reason: "unverified" };
  }
  if (verification.hash !== entry.installedHash) {
    if (!force) return { action: "conflict", path: entry.path, reason: "modified" };
  }
  return { action: "remove", path: entry.path, kind: "file", plannedState: snapshotState(verification) };
}

/** Plans one owned symlink: force may bypass a known target mismatch, never an unknown target. */
function planSymlink(entry: OwnedEntry, verification: UninstallVerification, force: boolean): UninstallAction {
  if (verification.kind !== "symlink") {
    return { action: "conflict", path: entry.path, reason: "diverged" };
  }
  if (entry.linkTarget === undefined || verification.linkTarget === undefined) {
    return { action: "conflict", path: entry.path, reason: "unverified" };
  }
  if (entry.linkTarget !== verification.linkTarget) {
    if (!force) return { action: "conflict", path: entry.path, reason: "modified" };
  }
  return { action: "remove", path: entry.path, kind: "symlink", plannedState: snapshotState(verification) };
}

/**
 * Plans one mutation. Restoration needs a supported source: file before-image bytes, recorded link
 * text, an empty directory's mode, or a mode change on unchanged content. Without one the change is
 * detect-only. The current object must still equal the recorded installed state (a fingerprint for
 * a file, link text for a symlink, the kind for a directory) before uninstall replaces or changes it.
 * A directory can only change its mode in place: it is never replaced by another node.
 */
function planMutation(
  entry: MutatedEntry,
  verification: UninstallVerification,
  isShared: (path: AbsolutePath) => boolean,
): UninstallAction {
  const { path } = entry;
  if (isShared(path)) return { action: "conflict", path, reason: "shared-owner" };
  // No supported source: the install's edit is detectable but not reversible (D2).
  const source = mutatedRestoreSource(entry);
  if (!source) return { action: "detected", path, kind: "mutated" };
  if (!verification.exists) return { action: "conflict", path, reason: "diverged" };
  const mismatch = installedStateMismatch(entry, verification);
  if (mismatch) return { action: "conflict", path, reason: mismatch };
  if (verification.kind === "directory" && source.kind !== "mode") return { action: "detected", path, kind: "mutated" };
  return {
    action: "restore",
    path,
    kind: verification.kind ?? "file",
    ...restoreFields(source),
    plannedState: snapshotState(verification),
  };
}

/** Whether the current object still equals the recorded installed state. */
function installedStateMismatch(entry: MutatedEntry, verification: UninstallVerification): UninstallConflictReason | undefined {
  if (entry.installedKind === "symlink") {
    if (verification.kind !== "symlink") return "diverged";
    if (entry.installedLinkTarget === undefined || verification.linkTarget === undefined) return "unverified";
    return verification.linkTarget === entry.installedLinkTarget ? undefined : "diverged";
  }
  if (entry.installedKind === "directory") return verification.kind === "directory" ? undefined : "diverged";
  if (verification.kind !== undefined && verification.kind !== "file") return "diverged";
  if (verification.hash === undefined) return "unreadable";
  if (entry.installedHash === undefined) return "unverified";
  return verification.hash === entry.installedHash ? undefined : "diverged";
}

/** Plans one deletion: restore only while the path is still absent and a supported source exists. */
function planDeletion(
  entry: DeletedEntry,
  verification: UninstallVerification,
  isShared: (path: AbsolutePath) => boolean,
): UninstallAction {
  const { path } = entry;
  if (isShared(path)) return { action: "conflict", path, reason: "shared-owner" };
  // As with a mutation, a deletion without a supported source cannot be reversed.
  const source = deletedRestoreSource(entry);
  if (!source) return { action: "detected", path, kind: "deleted" };
  if (verification.exists) return { action: "conflict", path, reason: "diverged" };
  return {
    action: "restore",
    path,
    kind: source.kind === "symlink" || source.kind === "directory" ? source.kind : "file",
    ...restoreFields(source),
    plannedState: snapshotState(verification),
  };
}

/** Copies the state used for this decision so every destructive action is tied to its plan. */
function snapshotState(verification: UninstallVerification): UninstallVerification {
  return { ...verification };
}

/**
 * Renders a plan as stable lines. `dry-run` and `apply` share the same action order and the same
 * per-action logic, so a dry run cannot enumerate anything the real run would not attempt. A
 * `remove`/`restore` on an `observed` record is labeled and prefaced with the caveat that explains
 * the label (D11); a plan with nothing destructive to do stays exactly as long as its action list.
 * With `collapse`, routine actions inside fully owned directories fold into one line per directory;
 * restores, detected changes and real conflicts stay listed.
 */
export function formatUninstallPlan(
  plan: UninstallPlan,
  mode: "dry-run" | "apply",
  collapse?: { record: OwnedRecord; hint: string },
): string[] {
  const marker = ownershipMarker(plan.confidence);
  const items = plan.actions.map((action): PathLine => {
    switch (action.action) {
      case "remove": {
        const verb = mode === "dry-run" ? "would remove" : "remove";
        return { path: action.path, line: `${verb} ${action.path}${marker}`, fold: verb };
      }
      case "restore":
        return { path: action.path, line: `${mode === "dry-run" ? "would restore" : "restore"} ${action.path}${marker}` };
      case "skip":
        return { path: action.path, line: `skip ${action.path} (${action.reason})`, fold: `skipped (${action.reason})` };
      case "detected":
        // Detect-only: the install changed this path but captured no before-image, so there is no
        // restore to plan. Say so plainly in both dry-run and apply mode.
        return {
          path: action.path,
          line: action.kind === "deleted"
            ? `detected ${action.path} was removed during install (not restored; no before-image was captured)`
            : `detected ${action.path} changed during install (not restored; no before-image was captured)`,
        };
      case "conflict":
        return {
          path: action.path,
          line: mode === "dry-run" ? `conflict ${action.path} (${action.reason})` : `keep ${action.path} (${action.reason})`,
          ...(ROUTINE_CONFLICTS.has(action.reason) ? { fold: action.reason } : {}),
        };
    }
  });
  const lines = collapse ? collapsePathLines(items, collapse.record, collapse.hint) : items.map((item) => item.line);

  const destructive = plan.actions.some((action) => action.action === "remove" || action.action === "restore");
  const note = destructive ? ownershipNote(plan.confidence) : undefined;
  return note === undefined ? lines : [note, ...lines];
}
