import type { BlobId, Storage } from "./storage";
import type { DeletedEntry, MutatedEntry } from "../types";

/**
 * What a restore puts back. A regular file needs verified before-image bytes. A symlink or empty
 * directory is recreated from its recorded link text or permission bits. `mode` changes permission
 * bits in place on the same object when the content is known to be unchanged.
 */
export type RestoreSource =
  | { kind: "file"; blob: BlobId; mode?: number }
  | { kind: "symlink"; target: string }
  | { kind: "directory"; mode: number }
  | { kind: "mode"; mode: number };

/** The restore fields a planned action carries; absent `beforeKind` means a file before-image. */
export type RestoreFields = {
  beforeBlob?: BlobId;
  beforeKind?: "symlink" | "directory" | "mode";
  linkTarget?: string;
  mode?: number;
};

/** Native application input: verified bytes for a file, recorded metadata for everything else. */
export type NativeRestoreSource =
  | { kind: "file"; bytes: Uint8Array; mode?: number }
  | Exclude<RestoreSource, { kind: "file" }>;

const ordinaryMode = (mode: unknown): mode is number => Number.isInteger(mode) && (mode as number) >= 0 && (mode as number) <= 0o777;
const HASH = /^[a-f0-9]{64}$/;

/**
 * Restoration verifies what it wrote by opening it, so a file must be owner-readable and a directory
 * owner-readable and searchable. A more restrictive recorded mode stays detect-only.
 */
export function ownerAccessible(kind: string, mode: number | undefined): boolean {
  if (mode === undefined) return true;
  return kind === "directory" ? (mode & 0o500) === 0o500 : (mode & 0o400) === 0o400;
}

/** The source a recorded deletion supports, or undefined when it is detect-only. */
export function deletedRestoreSource(entry: DeletedEntry): RestoreSource | undefined {
  if (entry.kind === "symlink") return entry.linkTarget ? { kind: "symlink", target: entry.linkTarget } : undefined;
  if (entry.kind === "directory")
    return entry.mode === undefined || !ownerAccessible("directory", entry.mode) ? undefined : { kind: "directory", mode: entry.mode };
  return entry.beforeBlob === undefined || !ownerAccessible("file", entry.mode) ? undefined : { kind: "file", blob: entry.beforeBlob, ...(entry.mode === undefined ? {} : { mode: entry.mode }) };
}

/**
 * The source a recorded mutation supports. A directory whose installed state is still a directory
 * only changed metadata, so its mode is restored in place. A regular file without a before-image
 * can still have its mode restored when both fingerprints prove its content did not change.
 */
export function mutatedRestoreSource(entry: MutatedEntry): RestoreSource | undefined {
  if (entry.kind === "symlink") return entry.linkTarget ? { kind: "symlink", target: entry.linkTarget } : undefined;
  if (entry.kind === "directory") {
    if (entry.mode === undefined || !ownerAccessible("directory", entry.mode)) return undefined;
    return entry.installedKind === "directory" ? { kind: "mode", mode: entry.mode } : { kind: "directory", mode: entry.mode };
  }
  if (!ownerAccessible("file", entry.mode)) return undefined;
  if (entry.beforeBlob !== undefined)
    return { kind: "file", blob: entry.beforeBlob, ...(entry.mode === undefined ? {} : { mode: entry.mode }) };
  if (
    entry.installedKind === undefined &&
    entry.mode !== undefined &&
    entry.beforeHash !== undefined &&
    entry.beforeHash === entry.installedHash
  )
    return { kind: "mode", mode: entry.mode };
  return undefined;
}

export function restoreFields(source: RestoreSource): RestoreFields {
  switch (source.kind) {
    case "file":
      return { beforeBlob: source.blob, ...(source.mode === undefined ? {} : { mode: source.mode }) };
    case "symlink":
      return { beforeKind: "symlink", linkTarget: source.target };
    case "directory":
      return { beforeKind: "directory", mode: source.mode };
    case "mode":
      return { beforeKind: "mode", mode: source.mode };
  }
}

/** Strictly parses persisted restore fields; any other combination is malformed. */
export function restoreSourceOf(fields: RestoreFields): RestoreSource | undefined {
  const { beforeBlob, beforeKind, linkTarget, mode } = fields;
  if (mode !== undefined && !ordinaryMode(mode)) return undefined;
  if (beforeKind === undefined) {
    if (typeof beforeBlob !== "string" || !HASH.test(beforeBlob) || linkTarget !== undefined) return undefined;
    return { kind: "file", blob: beforeBlob, ...(mode === undefined ? {} : { mode }) };
  }
  if (beforeBlob !== undefined) return undefined;
  if (beforeKind === "symlink")
    return typeof linkTarget === "string" && linkTarget.length > 0 && !linkTarget.includes("\0") && mode === undefined
      ? { kind: "symlink", target: linkTarget }
      : undefined;
  if (linkTarget !== undefined || mode === undefined) return undefined;
  if (beforeKind === "directory") return { kind: "directory", mode };
  if (beforeKind === "mode") return { kind: "mode", mode };
  return undefined;
}

/** Loads and verifies file bytes; other sources need no blob. */
export async function nativeRestoreSource(
  fields: RestoreFields,
  getBlob: Storage["getBlob"],
): Promise<NativeRestoreSource> {
  const source = restoreSourceOf(fields);
  if (!source) throw new Error("restore source is malformed");
  if (source.kind !== "file") return source;
  const bytes = await getBlob(source.blob);
  if (!bytes || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== source.blob)
    throw new Error("required before-image is missing or corrupt");
  return { kind: "file", bytes, ...(source.mode === undefined ? {} : { mode: source.mode }) };
}

export function describeRestoreSource(source: RestoreSource): string {
  switch (source.kind) {
    case "file":
      return `before-image ${source.blob}`;
    case "symlink":
      return `recorded link text ${JSON.stringify(source.target)}`;
    case "directory":
      return `an empty directory with mode ${source.mode.toString(8)}`;
    case "mode":
      return `recorded mode ${source.mode.toString(8)} on the same object`;
  }
}
