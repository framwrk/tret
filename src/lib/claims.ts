// The one rule for "does another record claim this path?".
//
// Trace, interrupted recovery, approval, planning and unclaim all ask `otherClaims`, so a path one
// of them refuses is a path the others see as claimed too: trace never adds a candidate the planner
// would report as `shared-owner`, and `unclaim` can resolve every conflict the planner reports.

import type { AbsolutePath, RecordV3 } from "../types";
import { NativeDirectory, type NodeIdentity, nativeRealpath } from "./native-filesystem";
import { basename, dirname, join, resolve } from "node:path";
import { managedPackageRemovalScope } from "./package-manager";

/**
 * Why another record claims a path, most specific first:
 * - `same-path`: it records this exact path, as an entry or as its executable.
 * - `managed-scope`: the path is inside its managed install root or package scope.
 * - `contains-claim`: the path is a directory that holds something it claims.
 * - `same-object`: it records another name for the object currently at this path.
 */
export type ClaimReason = "same-path" | "managed-scope" | "contains-claim" | "same-object";

/** One other record's claim on a path, with the recorded path that makes the claim. */
export type Claim = { record: RecordV3; path: AbsolutePath; reason: ClaimReason };

/** Every other record's claims, prepared once so each path costs its own depth, not a record scan. */
export type OtherClaims = {
  has(path: AbsolutePath): boolean;
  /** Each claiming record once, in record order, with its most specific reason. */
  on(path: AbsolutePath): readonly Claim[];
};

/**
 * Collects the claims of every record except `self`. Recorded spellings are always compared, so an
 * absent or unreadable path keeps every claim its spelling proves. Disk state can only add claims:
 * parent aliases are resolved, and two names of one object count as one. Two spellings that differ
 * only by case match when either record's filesystem is case-insensitive (D10).
 *
 * Other records are resolved when this is called and each path when it is first asked about; the
 * answer for a path then stays the same for this value, so callers sharing it cannot disagree.
 */
export function otherClaims(records: readonly RecordV3[], self: RecordV3, home = process.env.HOME): OtherClaims {
  const others = records.filter((record) => record.id !== self.id);
  const position = new Map(others.map((record, index) => [record, index]));
  const parents = new Map<string, string | undefined>();
  const canonical = (path: string): string => {
    const parent = dirname(path);
    if (!parents.has(parent)) parents.set(parent, realpath(parent));
    const resolved = parents.get(parent);
    return resolved === undefined ? path : join(resolved, basename(path));
  };
  const canonicalScope = (path: string): string => realpath(path) ?? canonical(path);

  const recorded = claimIndex(others, self, (record) => recordClaims(record, home));
  const resolved = claimIndex(others, self, (record) =>
    recordClaims(
      {
        ...record,
        ...(record.managedInstall
          ? { managedInstall: { ...record.managedInstall, root: canonicalScope(record.managedInstall.root) } }
          : {}),
        ...(record.managedBy?.globalRoot
          ? { managedBy: { ...record.managedBy, globalRoot: canonicalScope(record.managedBy.globalRoot) } }
          : {}),
      },
      home ? canonicalScope(home) : undefined,
      canonical,
    ),
  );
  const objects = new Map<string, Claim[]>();
  for (const record of others) {
    const paths = [...recordedEntries(record)].map((entry) => entry.path);
    for (const { path, key } of objectKeys(paths)) append(objects, key, { record, path, reason: "same-object" });
  }

  const answers = new Map<AbsolutePath, readonly Claim[]>();
  const on = (path: AbsolutePath): readonly Claim[] => {
    const known = answers.get(path);
    if (known) return known;
    const [object] = objects.size === 0 ? [] : objectKeys([path]);
    const best = new Map<RecordV3, Claim>();
    for (const claim of [...recorded(path), ...resolved(canonical(path)), ...((object && objects.get(object.key)) ?? [])]) {
      const current = best.get(claim.record);
      if (!current || SPECIFICITY.indexOf(claim.reason) < SPECIFICITY.indexOf(current.reason))
        best.set(claim.record, { record: claim.record, path: claim.path, reason: claim.reason });
    }
    const claims = [...best.values()].sort((a, b) => position.get(a.record)! - position.get(b.record)!);
    answers.set(path, claims);
    return claims;
  };
  return { on, has: (path) => on(path).length > 0 };
}

/** The record sections a claim can be dropped from, in the order uninstall planning checks them. */
export type OwnershipSection = "owned" | "mutated" | "deleted";

/**
 * The outcome of dropping one record's claim on a path (D4). `not-claimed` means the selected record
 * does not record the path; `not-shared` means no other record claims it, so dropping the entry would
 * strand the path instead of resolving a conflict.
 */
export type UnclaimResult =
  | { ok: true; record: RecordV3; removed: OwnershipSection[]; remaining: readonly Claim[] }
  | { ok: false; reason: "not-claimed" | "not-shared" };

/**
 * Drops `record`'s own entry for one path, leaving every other record's claim and evidence untouched.
 * This is the explicit resolution for a `shared-owner` conflict: it changes no files and never
 * transfers a claim, so the remaining owner keeps exactly what its capture recorded. Entries below or
 * above the path are never dropped with it. A case variant of the path matches only when either side
 * recorded a case-insensitive filesystem (D10).
 */
export function unclaimSharedPath(
  record: RecordV3,
  path: AbsolutePath,
  records: readonly RecordV3[],
  home = process.env.HOME,
): UnclaimResult {
  const remaining = otherClaims(records, record, home).on(path);
  const foldCase = !record.caseSensitive || remaining.some((claim) => !claim.record.caseSensitive);
  const keep = (entry: { path: AbsolutePath }): boolean =>
    entry.path !== path && !(foldCase && entry.path.toLowerCase() === path.toLowerCase());

  const owned = record.owned.filter(keep);
  const mutated = record.mutated.filter(keep);
  const deleted = record.deleted.filter(keep);

  const removed: OwnershipSection[] = [];
  if (owned.length !== record.owned.length) removed.push("owned");
  if (mutated.length !== record.mutated.length) removed.push("mutated");
  if (deleted.length !== record.deleted.length) removed.push("deleted");

  if (removed.length === 0) return { ok: false, reason: "not-claimed" };
  if (remaining.length === 0) return { ok: false, reason: "not-shared" };
  return { ok: true, record: { ...record, owned, mutated, deleted }, removed, remaining };
}

/** One record path that would be affected by a delegated removal. */
export type DelegatedRemovalConflict = {
  scope: AbsolutePath;
  path: AbsolutePath;
  recordName: string;
};

/**
 * Finds the first claim from another record inside each delegated removal scope. Only recorded
 * spellings are compared: this names overlaps for a removal that is already refused as unverified.
 */
export function findDelegatedRemovalConflicts(
  scopes: readonly AbsolutePath[],
  records: readonly RecordV3[],
  removingRecord: RecordV3,
  home: AbsolutePath | undefined,
): DelegatedRemovalConflict[] {
  if (scopes.length === 0) return [];
  const others = records.filter((record) => record !== removingRecord);
  const recorded = claimIndex(others, removingRecord, (record) => recordClaims(record, home));
  return scopes.flatMap((scope) => {
    const [first] = recorded(scope).sort((a, b) => a.order - b.order);
    return first ? [{ scope, path: first.path, recordName: first.record.name }] : [];
  });
}

/** Formats an overlap for uninstall and forced-reinstall diagnostics. */
export function formatDelegatedRemovalConflict(conflict: DelegatedRemovalConflict): string {
  return `conflict: delegated removal of ${conflict.scope} overlaps ${conflict.path}, claimed by ${conflict.recordName}`;
}

const SPECIFICITY: readonly ClaimReason[] = ["same-path", "managed-scope", "contains-claim", "same-object"];

/** `order` follows record order, then the order `recordClaims` lists one record's claims. */
type Hit = Claim & { order: number };

type RecordClaim = {
  path: AbsolutePath;
  /** Managed scopes claim their whole subtree, so a path inside one is claimed too. */
  recursive?: boolean;
};

function* recordedEntries(record: RecordV3): Generator<{ path: AbsolutePath }> {
  yield* record.owned;
  yield* record.mutated;
  yield* record.deleted;
}

function* recordClaims(
  record: RecordV3,
  home: AbsolutePath | undefined,
  entryPath: (path: AbsolutePath) => AbsolutePath = (path) => path,
): Generator<RecordClaim> {
  if (record.executable !== "") yield { path: record.executable };
  for (const entry of recordedEntries(record)) yield { path: entryPath(entry.path) };
  if (record.managedInstall !== undefined) yield { path: record.managedInstall.root, recursive: true };

  if (record.managedBy !== undefined) {
    const packageScope = managedPackageRemovalScope(record.managedBy, home);
    if (packageScope !== undefined) yield { path: packageScope, recursive: true };
  }
}

/**
 * Indexes claims by path so a lookup walks only the asked path's own ancestors. Records that need
 * case folding against `self` are kept apart, because each pair of records decides that by itself.
 */
function claimIndex(
  others: readonly RecordV3[],
  self: RecordV3,
  claimsOf: (record: RecordV3) => Iterable<RecordClaim>,
): (path: AbsolutePath) => Hit[] {
  const tree = () => ({ at: new Map<string, Hit[]>(), above: new Map<string, Hit[]>(), scopes: new Map<string, Hit[]>() });
  const exact = tree();
  const folded = tree();
  let order = 0;
  for (const record of others) {
    const foldCase = !self.caseSensitive || !record.caseSensitive;
    const { at, above, scopes } = foldCase ? folded : exact;
    for (const { path, recursive } of claimsOf(record)) {
      const key = pathKey(path, foldCase);
      const hit = { record, path, order: order++ };
      append(at, key, { ...hit, reason: "same-path" });
      if (recursive) append(scopes, key, { ...hit, reason: "managed-scope" });
      // An ancestor this record already reached has all of its own ancestors indexed as well.
      for (const ancestor of ancestors(key)) if (!append(above, ancestor, { ...hit, reason: "contains-claim" })) break;
    }
  }
  return (path) => {
    const hits: Hit[] = [];
    for (const [index, foldCase] of [[exact, false], [folded, true]] as const) {
      if (index.at.size === 0) continue;
      const key = pathKey(path, foldCase);
      hits.push(...(index.at.get(key) ?? []), ...(index.above.get(key) ?? []));
      for (const ancestor of ancestors(key)) hits.push(...(index.scopes.get(ancestor) ?? []));
    }
    return hits;
  };
}

/** Keeps the first hit per record and key; records are added one after another. */
function append<T extends Claim>(index: Map<string, T[]>, key: string, hit: T): boolean {
  const hits = index.get(key);
  if (hits?.at(-1)?.record === hit.record) return false;
  if (hits) hits.push(hit);
  else index.set(key, [hit]);
  return true;
}

function pathKey(path: AbsolutePath, foldCase: boolean): string {
  const resolved = resolve(path);
  return foldCase ? resolved.toLowerCase() : resolved;
}

function* ancestors(key: string): Generator<string> {
  for (let parent = dirname(key); parent !== key; key = parent, parent = dirname(key)) yield parent;
}

function realpath(path: string): string | undefined {
  try {
    return nativeRealpath(path);
  } catch {
    return undefined;
  }
}

/**
 * The identity of the object now at each path, without following a final link; absent or unreadable
 * paths are left out. Each parent directory is opened once, however many of its children are asked for.
 */
function* objectKeys(paths: Iterable<AbsolutePath>): Generator<{ path: AbsolutePath; key: string }> {
  const siblings = new Map<string, AbsolutePath[]>();
  for (const path of paths) {
    const parent = dirname(path);
    const known = siblings.get(parent);
    if (known) known.push(path);
    else siblings.set(parent, [path]);
  }
  for (const [parent, children] of siblings) {
    let directory: NativeDirectory;
    try {
      directory = new NativeDirectory(parent);
    } catch {
      continue;
    }
    try {
      for (const path of children) {
        const node = inspect(directory, basename(path));
        if (node) yield { path, key: `${node.dev}:${node.ino}:${node.kind}` };
      }
    } finally {
      directory.close();
    }
  }
}

function inspect(directory: NativeDirectory, name: string): NodeIdentity | undefined {
  try {
    return directory.inspect(name);
  } catch {
    return undefined;
  }
}
