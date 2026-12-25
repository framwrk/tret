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
import { cleanupClaimChecker } from "./delegated-removal";
import { filesystemIdentity } from "./filesystem-identity";
import { join } from "node:path";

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
export type UninstallSkipReason =
  | "absent"
  /** Only in receipts written by older versions; the planner no longer emits these. */
  | "not-owned"
  | "already-empty"
  | "not-empty";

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
 * Which recorded change a `detected` action reports. Older versions planned one for a change with no
 * supported before-state; it is now a `restoration-unavailable` conflict, but receipts already on
 * disk still hold the action.
 */
export type UninstallDetectedKind = "mutated" | "deleted";

/**
 * One planned uninstall step. A `conflict` blocks completion until it is resolved or reconsidered in
 * a new plan. `detected` is never planned any more; it stays here because persisted plans contain it.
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
   * True when a conflict blocks a fully clean uninstall, including a recorded mutation or deletion
   * with no supported before-state to restore.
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
function listChildren(path: AbsolutePath): AbsolutePath[] {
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

/** Every path any record other than `selfId` claims, prepared for case-correct overlap checks (D10). */
export type OtherClaims = {
  /** Raw paths, matched exactly whatever the case behavior. */
  exact: Set<AbsolutePath>;
  /** Case-folded paths claimed by records whose filesystem was case-insensitive. */
  foldedInsensitive: Set<string>;
  /** Case-folded paths from every other record, for a case-insensitive record being planned. */
  foldedAll: Set<string>;
};

export function claimedByOthers(records: RecordV3[], selfId: string): OtherClaims {
  const claims: OtherClaims = { exact: new Set(), foldedInsensitive: new Set(), foldedAll: new Set() };
  for (const record of records) {
    if (record.id === selfId) continue;
    for (const path of claimedPaths(record)) {
      claims.exact.add(path);
      claims.foldedAll.add(path.toLowerCase());
      if (!record.caseSensitive) claims.foldedInsensitive.add(path.toLowerCase());
    }
  }
  return claims;
}

function* claimedPaths(record: RecordV3): Generator<AbsolutePath> {
  for (const entry of record.owned) yield entry.path;
  for (const entry of record.mutated) yield entry.path;
  for (const entry of record.deleted) yield entry.path;
}

/**
 * Whether any other record could claim `path` (D4). A case-folded match only counts when either
 * side recorded a case-insensitive filesystem (D10): on such a mount two spellings name one file,
 * so treating them as distinct claims would let an uninstall delete a path another record owns.
 */
export function sharedClaim(claims: OtherClaims, path: AbsolutePath, caseSensitive: boolean): boolean {
  if (claims.exact.has(path)) return true;
  const folded = path.toLowerCase();
  if (claims.foldedInsensitive.has(folded)) return true;
  return !caseSensitive && claims.foldedAll.has(folded);
}

/** The record sections a claim can live in, in the order uninstall planning checks them. */
export type OwnershipSection = "owned" | "mutated" | "deleted";

/** Another record that still claims a path after an unclaim. */
export type OwnershipClaimant = { id: string; name: string };

/**
 * The outcome of dropping one record's claim on a path (D4). `not-claimed` means the selected record
 * does not claim the path; `not-shared` means it was the only claimant, so dropping the claim would
 * strand the path instead of resolving a conflict.
 */
export type UnclaimResult =
  | { ok: true; record: RecordV3; removed: OwnershipSection[]; remaining: OwnershipClaimant[] }
  | { ok: false; reason: "not-claimed" | "not-shared" };

/**
 * Drops `record`'s claim on one path, leaving every other record's claim and evidence untouched.
 * This is the explicit resolution for a `shared-owner` conflict: it changes no files and never
 * transfers a claim, so the remaining owner keeps exactly what its capture recorded. A case variant
 * matches only when either side recorded a case-insensitive filesystem, the same rule the planner
 * uses (D10). The record is returned unchanged when the path is not claimed or is not shared.
 */
export function unclaimSharedPath(record: RecordV3, path: AbsolutePath, records: readonly RecordV3[]): UnclaimResult {
  const remaining = records.filter((other) => other.id !== record.id && recordClaimsPath(other, path, record.caseSensitive));
  // A case variant names the same file when either side's filesystem is case-insensitive (D10).
  const foldCase = !record.caseSensitive || remaining.some((other) => !other.caseSensitive);
  const matches = (candidate: AbsolutePath): boolean =>
    candidate === path || (foldCase && candidate.toLowerCase() === path.toLowerCase());

  const owned = record.owned.filter((entry) => !matches(entry.path));
  const mutated = record.mutated.filter((entry) => !matches(entry.path));
  const deleted = record.deleted.filter((entry) => !matches(entry.path));

  const removed: OwnershipSection[] = [];
  if (owned.length !== record.owned.length) removed.push("owned");
  if (mutated.length !== record.mutated.length) removed.push("mutated");
  if (deleted.length !== record.deleted.length) removed.push("deleted");

  if (removed.length === 0) return { ok: false, reason: "not-claimed" };
  if (remaining.length === 0) return { ok: false, reason: "not-shared" };

  return {
    ok: true,
    record: { ...record, owned, mutated, deleted },
    removed,
    remaining: remaining.map(({ id, name }) => ({ id, name })),
  };
}

/** Whether one record claims `path`, under the same D10 case model as `sharedClaim`. */
function recordClaimsPath(record: RecordV3, path: AbsolutePath, plannedCaseSensitive: boolean): boolean {
  const folded = path.toLowerCase();
  for (const claim of claimedPaths(record)) {
    if (claim === path) return true;
    if ((!plannedCaseSensitive || !record.caseSensitive) && claim.toLowerCase() === folded) return true;
  }
  return false;
}

/**
 * The real planner: it verifies every owned, mutated, and deleted path against current disk state
 * before emitting anything, keeps shared paths and, unless forced, diverged paths, removes
 * an owned directory only when this record's own removals leave it empty, and restores only from a
 * before-image that still matches the recorded installed state. Destructive actions retain the
 * inspected state so the applier can reject changes made after this plan. It never touches disk.
 */
export class VerifiedUninstallPlanner implements UninstallPlanner {
  /** `inspect` reads one path's current state, so a report can plan from the inspection it displays. */
  constructor(private readonly inspect: (path: AbsolutePath) => UninstallVerification = inspectPath) {}

  async plan(record: RecordV3, context: UninstallPlanContext = {}): Promise<UninstallPlan> {
    const { inspect } = this;
    const force = context.force ?? false;
    const claims = claimedByOthers(context.otherRecords ?? [], record.id);
    const canonicalClaims = cleanupClaimChecker(context.otherRecords ?? [], record, context.home);
    const isShared = (path: AbsolutePath): boolean => sharedClaim(claims, path, record.caseSensitive) || canonicalClaims(path);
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
      if (action.action !== "remove" && action.action !== "restore") return action;
      const matching = candidates.get(`${section}\0${action.path}`) ?? [];
      const decision = matching.length === 1 ? evidence.get(matching[0]!.id) : undefined;
      let reason: UninstallConflictReason | undefined;
      if (action.action === "restore" && action.mode !== undefined && (action.mode & 0o7000) !== 0) reason = "restoration-unavailable";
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
      return decision?.authority === "user-approved" ? { ...action, approval: decision.approval } : action;
    };
    // Paths the plan will leave absent.
    const gone = new Set<AbsolutePath>();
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
        const planned = planDirectory(entry, verification, gone);
        if (planned.action === "remove" && sudoNeeded(verification)) requiresSudo = true;
        const action = await checked(planned, "owned", verification);
        actions.push(action);
        if (action.action === "remove") gone.add(entry.path);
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

    // Mutations restore only from a supported source while the installed state still matches.
    for (const entry of record.mutated) {
      const verification = inspect(entry.path);
      const action = await checked(planMutation(entry, verification, isShared), "mutated", verification);
      actions.push(action);
      if (action.action === "restore" && sudoNeeded(verification)) requiresSudo = true;
    }

    // Deletions restore only while the path is still absent; a recreated path is the user's.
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
      incomplete: actions.some((action) => action.action === "conflict"),
    };
  }
}

/** Plans one owned directory: removed only when this plan's removals leave nothing behind, never recursed. */
function planDirectory(entry: OwnedEntry, verification: UninstallVerification, gone: ReadonlySet<AbsolutePath>): UninstallAction {
  if (verification.kind !== "directory") return { action: "conflict", path: entry.path, reason: "diverged" };
  if (listChildren(entry.path).some((child) => !gone.has(child)))
    return { action: "conflict", path: entry.path, reason: "not-empty" };
  return { action: "remove", path: entry.path, kind: "directory", plannedState: snapshotState(verification) };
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
 * text, an empty directory's mode, or a mode change on unchanged content. Without one the change
 * needs manual reconciliation. The current object must still equal the recorded installed state (a
 * fingerprint for a file, link text for a symlink, the kind for a directory) before uninstall
 * replaces or changes it.
 * A directory can only change its mode in place: it is never replaced by another node.
 */
function planMutation(
  entry: MutatedEntry,
  verification: UninstallVerification,
  isShared: (path: AbsolutePath) => boolean,
): UninstallAction {
  const { path } = entry;
  if (isShared(path)) return { action: "conflict", path, reason: "shared-owner" };
  // No supported source: the install's edit was observed but is not reversible.
  const source = mutatedRestoreSource(entry);
  if (!source) return { action: "conflict", path, reason: "restoration-unavailable" };
  if (!verification.exists) return { action: "conflict", path, reason: "diverged" };
  const mismatch = installedStateMismatch(entry, verification);
  if (mismatch) return { action: "conflict", path, reason: mismatch };
  if (verification.kind === "directory" && source.kind !== "mode")
    return { action: "conflict", path, reason: "restoration-unavailable" };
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
  if (!source) return { action: "conflict", path, reason: "restoration-unavailable" };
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
        // Only a plan persisted by an older version holds this action.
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
