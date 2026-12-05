import { CaptureBudget, CaptureBudgetError } from "./budget";
import { NativeDirectory, nativeRealpath } from "../native-filesystem";
import { basename, dirname, join } from "node:path";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, writeSync } from "node:fs";
import { isSensitiveBackupPath } from "../../constants";
import { privateStateFilter } from "./self-state";
import { randomUUID } from "node:crypto";

/**
 * Before-image content streamed into a private staging file beside the blob store. The store
 * verifies its hash again and publishes it under `id` by rename, so capture never holds the bytes.
 */
export type StagedBeforeImage = { staged: string; id: string; size: number };

/** Captured before-image content: staged on disk in production, in memory for injected readers. */
export type BeforeImage = Uint8Array | StagedBeforeImage;

export function beforeImageSize(image: BeforeImage): number {
  return image instanceof Uint8Array ? image.byteLength : image.size;
}

/** Staged names are temporary-file names, so an interrupted capture is swept like any atomic write. */
export const STAGED_BEFORE_IMAGE = /^staged-[0-9]+-[0-9a-f-]{36}\.tmp$/;

/** Removes staged files that were never published; already-published content is unaffected. */
export function discardStagedBeforeImages(images: Iterable<BeforeImage>): void {
  for (const image of images) {
    if (image instanceof Uint8Array || !STAGED_BEFORE_IMAGE.test(basename(image.staged))) continue;
    let directory: NativeDirectory | undefined;
    try {
      directory = new NativeDirectory(dirname(image.staged), "no-follow");
      if (directory.inspect(basename(image.staged))?.kind === "file") directory.unlink(basename(image.staged), "file");
    } catch {
      /* The blob-store sweep removes stale temporary files. */
    } finally {
      directory?.close();
    }
  }
}

export function privateCaptureRoot(path: string, excluded: (path: string) => boolean): boolean {
  if (excluded(path)) return true;
  try {
    return excluded(nativeRealpath(path));
  } catch {
    return false;
  }
}

export async function readBackupContent(
  path: string,
  options: ContentReadOptions,
  excluded = privateStateFilter(),
  read?: typeof readBoundedContent,
): Promise<Uint8Array | undefined> {
  const canonical = backupPath(path, options, excluded);
  if (canonical === undefined) return undefined;
  return read ? read(path, options) : readBoundedContent(canonical, options);
}

/** Like `readBackupContent`, but streams eligible bytes into `stagingDirectory` instead of memory. */
export async function stageBackupContent(
  path: string,
  options: ContentReadOptions,
  stagingDirectory: string,
  excluded = privateStateFilter(),
): Promise<StagedBeforeImage | undefined> {
  const canonical = backupPath(path, options, excluded);
  return canonical === undefined ? undefined : stageBoundedContent(canonical, options, stagingDirectory);
}

function backupPath(path: string, options: ContentReadOptions, excluded: (path: string) => boolean): string | undefined {
  if (isSensitiveBackupPath(path) || excluded(path)) return undefined;
  let canonical: string;
  try {
    canonical = join(nativeRealpath(dirname(path)), basename(path));
  } catch {
    options.budget?.note(`before-image path could not be resolved: ${path}`);
    return undefined;
  }
  if (isSensitiveBackupPath(canonical) || excluded(canonical)) return undefined;
  return canonical;
}

export type ContentReadOptions = { budget?: CaptureBudget; maxBytes?: number };
const CHUNK_BYTES = 64 * 1024;

/** Reads only the pinned regular file's bounded initial size; changes during reading invalidate it. */
function content<T>(
  path: string,
  options: ContentReadOptions,
  resource: "backupBytes" | "hashBytes",
  read: (fd: number, size: number, budget: CaptureBudget) => T,
): T | undefined {
  const budget = options.budget ?? new CaptureBudget();
  budget.ensurePhase();
  let fd: number | undefined;
  try {
    budget.check();
    const named = lstatSync(path, { bigint: true });
    if (!named.isFile()) {
      budget.note(`content unavailable for unsupported node: ${path}`);
      return undefined;
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const initial = fstatSync(fd, { bigint: true });
    if (
      !initial.isFile() ||
      initial.dev !== named.dev ||
      initial.ino !== named.ino ||
      initial.size > BigInt(Number.MAX_SAFE_INTEGER)
    )
      return undefined;
    const size = Number(initial.size);
    if (options.maxBytes !== undefined && size > options.maxBytes) {
      budget.note(`content exceeds per-file byte limit: ${path}`);
      return undefined;
    }
    const result = read(fd, size, budget);
    if (result === undefined) return undefined;
    // Pseudo-files may report size zero while returning bytes. Reserve room for a one-byte EOF
    // probe rather than accepting a prefix as a complete before-image or installed fingerprint.
    if (budget.remaining(resource) < 1) {
      budget.note(`content EOF could not be verified within the byte budget: ${path}`);
      return undefined;
    }
    const extra = readSync(fd, new Uint8Array(1), 0, 1, null);
    budget.consume(resource, extra);
    if (extra !== 0) {
      budget.note(`content exceeds its initial stat size: ${path}`);
      return undefined;
    }
    const final = fstatSync(fd, { bigint: true });
    if (!(["dev", "ino", "size", "mode", "mtimeNs", "ctimeNs"] as const).every((key) => initial[key] === final[key])) {
      budget.note(`content changed during reading: ${path}`);
      return undefined;
    }
    budget.check();
    return result;
  } catch (error) {
    if (error instanceof CaptureBudgetError) throw error;
    budget.note(`content unavailable: ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function readBoundedContent(path: string, options: ContentReadOptions = {}): Promise<Uint8Array | undefined> {
  const budget = options.budget ?? new CaptureBudget();
  budget.ensurePhase();
  return content(
    path,
    { ...options, budget, maxBytes: Math.min(options.maxBytes ?? budget.limits.maxBlobBytes, budget.limits.maxBlobBytes) },
    "backupBytes",
    (fd, size) => {
      if (size > budget.remaining("backupBytes")) {
        budget.note(`aggregate backup byte budget exhausted before reading: ${path}`);
        return undefined;
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        budget.check();
        const count = readSync(fd, bytes, offset, Math.min(CHUNK_BYTES, size - offset), null);
        if (count === 0) throw new Error("file shrank during backup");
        budget.consume("backupBytes", count);
        offset += count;
      }
      return bytes;
    },
  );
}

/**
 * Streams one pinned regular file into an exclusively created private staging file in bounded
 * chunks, hashing as it copies. The same per-file, aggregate, EOF and change checks as an in-memory
 * read apply; any failure removes the staged file.
 */
export async function stageBoundedContent(
  path: string,
  options: ContentReadOptions,
  stagingDirectory: string,
): Promise<StagedBeforeImage | undefined> {
  const budget = options.budget ?? new CaptureBudget();
  budget.ensurePhase();
  const name = `staged-${process.pid}-${randomUUID()}.tmp`;
  let directory: NativeDirectory | undefined;
  let created = false;
  const discard = () => {
    if (!created || !directory) return;
    try {
      if (directory.inspect(name)?.kind === "file") directory.unlink(name, "file");
    } catch {
      /* The blob-store sweep removes stale temporary files. */
    }
  };
  try {
    const staged = content(
      path,
      { ...options, budget, maxBytes: Math.min(options.maxBytes ?? budget.limits.maxBlobBytes, budget.limits.maxBlobBytes) },
      "backupBytes",
      (fd, size) => {
        if (size > budget.remaining("backupBytes")) {
          budget.note(`aggregate backup byte budget exhausted before reading: ${path}`);
          return undefined;
        }
        directory = new NativeDirectory(stagingDirectory, "no-follow");
        const out = directory.openExclusive(name);
        created = true;
        try {
          fchmodSync(out, 0o600);
          const hash = new Bun.CryptoHasher("sha256");
          const buffer = new Uint8Array(CHUNK_BYTES);
          let offset = 0;
          while (offset < size) {
            budget.check();
            const count = readSync(fd, buffer, 0, Math.min(buffer.byteLength, size - offset), null);
            if (count === 0) throw new Error("file shrank during backup");
            budget.consume("backupBytes", count);
            hash.update(buffer.subarray(0, count));
            let written = 0;
            while (written < count) {
              const progress = writeSync(out, buffer, written, count - written);
              if (progress <= 0) throw new Error("before-image staging write made no progress");
              written += progress;
            }
            offset += count;
          }
          fsyncSync(out);
          return { staged: join(stagingDirectory, name), id: hash.digest("hex"), size };
        } finally {
          closeSync(out);
        }
      },
    );
    if (staged === undefined) discard();
    else directory!.sync();
    return staged;
  } catch (error) {
    discard();
    throw error;
  } finally {
    directory?.close();
  }
}

export function hashBoundedContentSync(path: string, options: ContentReadOptions = {}): string | undefined {
  const budget = options.budget ?? new CaptureBudget();
  budget.ensurePhase();
  return content(path, { ...options, budget }, "hashBytes", (fd, size) => {
    if (size > budget.remaining("hashBytes")) {
      budget.note(`aggregate fingerprint byte budget exhausted before reading: ${path}`);
      return undefined;
    }
    const hash = new Bun.CryptoHasher("sha256");
    const bytes = new Uint8Array(CHUNK_BYTES);
    let offset = 0;
    while (offset < size) {
      budget.check();
      const count = readSync(fd, bytes, 0, Math.min(bytes.byteLength, size - offset), null);
      if (count === 0) throw new Error("file shrank during hashing");
      budget.consume("hashBytes", count);
      hash.update(bytes.subarray(0, count));
      offset += count;
    }
    return hash.digest("hex");
  });
}

export async function hashBoundedContent(path: string, options: ContentReadOptions = {}): Promise<string | undefined> {
  return hashBoundedContentSync(path, options);
}
