// Display-only grouping for owned-path lists. The human printers use this to fold a fully owned
// directory into one line; records, approvals, JSON and the uninstall planner never see it. A
// collapsed root says nothing about authority: every descendant still needs its own approval.

import type { OwnedKind } from "../types";

/** The minimum shape every owned path has in a record or report. */
export type OwnedPath = { path: string; kind: OwnedKind };

/** The record state the collapse rule reads; `RecordV3` and `InspectReport` both fit it. */
export type OwnedRecord<E extends OwnedPath = OwnedPath> = {
  owned: readonly E[];
  mutated: readonly { path: string }[];
  deleted: readonly { path: string }[];
  caseSensitive: boolean;
};

/** Why one displayed path still has to be listed on its own under a collapsed root. */
export type OwnedAttention = { attention: boolean; conflict?: string };

export type OwnedAttentionMember<E extends OwnedPath> = { entry: E; conflict?: string };

export type OwnedRootGroup<E extends OwnedPath> = {
  kind: "root";
  /** The record's owned directory entry for the root. */
  root: E;
  /** The root's displayed entry, absent when the root was already tracked before this list. */
  rootEntry?: E;
  /** Displayed descendants folded into the root line. */
  members: E[];
  /** Displayed descendants that stay listed individually under the root. */
  attention: OwnedAttentionMember<E>[];
};

export type OwnedGroup<E extends OwnedPath> = { kind: "single"; entry: E } | OwnedRootGroup<E>;

const KIND_ORDER: readonly OwnedKind[] = ["file", "directory", "symlink", "unknown"];
const KIND_NAMES: Record<OwnedKind, { one: string; many: string }> = {
  file: { one: "file", many: "files" },
  directory: { one: "directory", many: "directories" },
  symlink: { one: "symlink", many: "symlinks" },
  unknown: { one: "unknown", many: "unknown" },
};

/** A recorded kind that needs attention without a disk check; `trace` and `find` use this. */
export function recordedKindNeedsAttention(entry: { kind: OwnedKind }): OwnedAttention {
  return { attention: entry.kind === "unknown" };
}

/** The kind counts used on a collapsed root line, e.g. `49 files, 23 directories, 7 symlinks`. */
export function summarizeKinds(entries: readonly { kind: OwnedKind }[]): string {
  const counts = new Map<OwnedKind, number>();
  for (const entry of entries) counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
  return KIND_ORDER.filter((kind) => (counts.get(kind) ?? 0) > 0)
    .map((kind) => {
      const count = counts.get(kind)!;
      const name = count === 1 ? KIND_NAMES[kind].one : KIND_NAMES[kind].many;
      return `${count} ${name}`;
    })
    .join(", ");
}

/**
 * Groups a displayed owned-path list for human output. A directory collapses only when it is
 * owned, every directory between it and each owned path inside it is owned, no mutated or deleted
 * path lies inside it, it needs no attention itself, and at least two displayed paths are inside.
 * The outermost qualifying directory wins; a symlink never collapses. Paths compare on
 * `D + "/"`, and in lowercase for a case-insensitive record.
 */
export function collapseOwned<E extends OwnedPath>(
  displayed: readonly E[],
  record: OwnedRecord<E>,
  needsAttention?: (entry: E) => OwnedAttention,
): Array<OwnedGroup<E>> {
  const key = (path: string): string => (record.caseSensitive ? path : path.toLowerCase());

  const ownedByKey = new Map<string, E>();
  for (const entry of record.owned) ownedByKey.set(key(entry.path), entry);
  const isOwnedDirectory = (pathKey: string): boolean => ownedByKey.get(pathKey)?.kind === "directory";

  const attentionCache = new WeakMap<E, OwnedAttention | undefined>();
  const attentionFor = (entry: E): OwnedAttention | undefined => {
    if (!attentionCache.has(entry)) attentionCache.set(entry, needsAttention?.(entry));
    return attentionCache.get(entry);
  };

  // One pass over the record: a directory breaks contiguity above any intermediate path that is not
  // an owned directory, and a mutated/deleted path blocks every owned directory above it.
  const broken = new Set<string>();
  const blocked = new Set<string>();
  const ineligible = new Set<string>();
  for (const entry of record.owned) {
    const entryKey = key(entry.path);
    if (entry.kind === "directory" && attentionFor(entry)?.attention) ineligible.add(entryKey);
    let gap = false;
    for (const parentKey of parentKeys(entryKey)) {
      if (isOwnedDirectory(parentKey)) {
        if (gap) broken.add(parentKey);
      } else {
        gap = true;
      }
    }
  }
  for (const entry of [...record.mutated, ...record.deleted]) {
    for (const parentKey of parentKeys(key(entry.path))) if (isOwnedDirectory(parentKey)) blocked.add(parentKey);
  }

  // One pass over the displayed list: every owned-directory ancestor gets each collapsible path
  // counted once. Attention rows stay flat, so they never make a directory worth summarizing.
  const insideCounts = new Map<string, number>();
  for (const entry of displayed) {
    if (attentionFor(entry)?.attention) continue;
    for (const parentKey of parentKeys(key(entry.path))) {
      if (isOwnedDirectory(parentKey)) insideCounts.set(parentKey, (insideCounts.get(parentKey) ?? 0) + 1);
    }
  }

  const candidates: Array<{ entry: E; key: string; depth: number }> = [];
  for (const [pathKey, entry] of ownedByKey) {
    if (entry.kind !== "directory") continue;
    if ((insideCounts.get(pathKey) ?? 0) < 2) continue;
    if (broken.has(pathKey) || blocked.has(pathKey) || ineligible.has(pathKey)) continue;
    candidates.push({ entry, key: pathKey, depth: depth(pathKey) });
  }
  candidates.sort((left, right) => left.depth - right.depth || left.key.localeCompare(right.key));

  // The shallowest qualifying directory wins, so nested roots fold into the outer one.
  const rootKeys = new Set<string>();
  for (const candidate of candidates) {
    let nested = false;
    for (const parentKey of parentKeys(candidate.key)) {
      if (rootKeys.has(parentKey)) {
        nested = true;
        break;
      }
    }
    if (!nested) rootKeys.add(candidate.key);
  }

  const groupsByRoot = new Map<string, OwnedRootGroup<E>>();
  for (const rootKey of rootKeys) groupsByRoot.set(rootKey, { kind: "root", root: ownedByKey.get(rootKey)!, members: [], attention: [] });
  const rootFor = (entryKey: string): E | undefined => {
    for (let current = entryKey; ; ) {
      const root = ownedByKey.get(current);
      if (rootKeys.has(current)) return root;
      const slash = current.lastIndexOf("/");
      if (slash <= 0) return undefined;
      current = current.slice(0, slash);
    }
  };

  for (const entry of displayed) {
    const entryKey = key(entry.path);
    const root = rootFor(entryKey);
    if (root === undefined) continue;

    const rootKey = key(root.path);
    const group = groupsByRoot.get(rootKey)!;
    if (entryKey === rootKey) {
      group.rootEntry = entry;
      continue;
    }

    const attention = attentionFor(entry);
    if (attention?.attention) {
      group.attention.push({ entry, ...(attention.conflict === undefined ? {} : { conflict: attention.conflict }) });
    } else {
      group.members.push(entry);
    }
  }

  // A root line goes where the root entry is. When the root is already tracked and absent from
  // this list (a trace), it goes where its first displayed descendant is.
  const displayedKeys = new Set(displayed.map((entry) => key(entry.path)));
  const groups: Array<OwnedGroup<E>> = [];
  const emitted = new Set<string>();
  for (const entry of displayed) {
    const entryKey = key(entry.path);
    const root = rootFor(entryKey);
    if (root === undefined) {
      groups.push({ kind: "single", entry });
      continue;
    }
    const rootKey = key(root.path);
    if (emitted.has(rootKey)) continue;
    if (entryKey === rootKey || !displayedKeys.has(rootKey)) {
      groups.push(groupsByRoot.get(rootKey)!);
      emitted.add(rootKey);
    }
  }

  return groups;
}

/** The strict ancestors of a normalized path key, nearest first. */
function* parentKeys(pathKey: string): Generator<string> {
  let current = pathKey;
  for (;;) {
    const slash = current.lastIndexOf("/");
    if (slash <= 0) return;
    current = current.slice(0, slash);
    yield current;
  }
}

function depth(pathKey: string): number {
  return pathKey.split("/").filter(Boolean).length;
}

/** One human line about one path. `fold` names the line in a collapsed directory's count; without it the line stays listed. */
export type PathLine = { path: string; line: string; fold?: string };

/** Plan conflicts that apply to nearly every path before approval; they fold instead of being listed. */
export const ROUTINE_CONFLICTS: ReadonlySet<string> = new Set(["unapproved", "not-empty", "scope-unverified"]);

/**
 * Folds routine lines under fully owned directories using the same rule as owned-path lists. The
 * directory's own line carries the counts; lines without `fold` stay listed beneath it. A footer
 * ending in `hint` is added when anything folded. Every line is returned without base indentation.
 */
export function collapsePathLines(items: readonly PathLine[], record: OwnedRecord, hint: string): string[] {
  type Item = OwnedPath & { item?: PathLine };
  const key = (path: string): string => (record.caseSensitive ? path : path.toLowerCase());
  const itemsByKey = new Map(items.map((item) => [key(item.path), item]));
  const owned: Item[] = record.owned.map((entry) => ({ path: entry.path, kind: entry.kind, item: itemsByKey.get(key(entry.path)) }));
  const ownedByKey = new Map(owned.map((entry) => [key(entry.path), entry]));
  const displayed: Item[] = items.map((item) => {
    const entry = ownedByKey.get(key(item.path));
    return entry?.item === item ? entry : { path: item.path, kind: "unknown", item };
  });

  // A path with no line of its own (or one that needs attention) can never be the collapsed root.
  const groups = collapseOwned(displayed, { ...record, owned }, (entry) => ({ attention: entry.item?.fold === undefined }));
  const lines: string[] = [];
  let collapsed = 0;
  let roots = 0;
  for (const group of groups) {
    if (group.kind === "single") {
      lines.push(group.entry.item!.line);
      continue;
    }
    roots++;
    collapsed += group.members.length;
    const counts = new Map<string, number>();
    for (const member of group.members) counts.set(member.item!.fold!, (counts.get(member.item!.fold!) ?? 0) + 1);
    const summary = [...counts].map(([label, count]) => `${count} ${label}`).join(", ");
    const inside = `${group.members.length} more ${group.members.length === 1 ? "path" : "paths"} inside: ${summary}`;
    lines.push(`${group.rootEntry?.item?.line ?? group.root.path}; ${inside}`);
    for (const member of group.attention) lines.push(`\t${member.entry.item!.line}`);
  }
  if (collapsed > 0) {
    lines.push(`${collapsed} ${collapsed === 1 ? "path" : "paths"} collapsed under ${roots} ${roots === 1 ? "directory" : "directories"}; ${hint}`);
  }
  return lines;
}
