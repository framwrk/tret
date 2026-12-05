import { CaptureBudget, CaptureBudgetError, DEFAULT_CAPTURE_LIMITS } from "./capture/budget";
import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stageBackupContent, stageBoundedContent } from "./capture/content";
import { FileStorage } from "./store";
import { captureBaseline } from "./capture/linux/inspect";
import { join } from "node:path";
import { tmpdir } from "node:os";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(limits: Partial<typeof DEFAULT_CAPTURE_LIMITS> = {}) {
  const home = mkdtempSync(join(tmpdir(), "tret-staged-images-"));
  roots.push(home);
  const store = new FileStorage({
    homeDir: home,
    backups: { enabled: true, sizeLimitBytes: 64 * 1024 * 1024 },
    limits: { ...DEFAULT_CAPTURE_LIMITS, ...limits },
  });
  return { home, store, staging: store.beforeImageStaging() };
}
const sha = (bytes: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const staged = (directory: string) => readdirSync(directory).filter((name) => name.startsWith("staged-"));

test("a large before-image streams to private staging and publishes by rename without changing identity", async () => {
  const { home, store, staging } = fixture();
  const source = join(home, "large.bin");
  const bytes = new Uint8Array(3 * 1024 * 1024 + 17).map((_, index) => index % 251);
  writeFileSync(source, bytes);
  const budget = new CaptureBudget();
  budget.beginPhase();
  const image = (await stageBoundedContent(source, { budget }, staging))!;
  expect(image.id).toBe(sha(bytes));
  expect(image.size).toBe(bytes.byteLength);
  expect(budget.used.backupBytes).toBe(bytes.byteLength);
  expect(statSync(image.staged).mode & 0o777).toBe(0o600);
  const { ino } = statSync(image.staged);
  const scan = spyOn(store as unknown as { objectBytes: () => number }, "objectBytes");
  expect(await store.putBlobs([image, image])).toEqual([
    { id: image.id, size: image.size },
    { id: image.id, size: image.size },
  ]);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(statSync(join(store.objectsDir, image.id)).ino).toBe(ino);
  expect(staged(store.objectsDir)).toEqual([]);
  expect(await store.getBlob(image.id)).toEqual(new Uint8Array(bytes));
});

test("staging refuses oversize, aggregate-exhausted, changing and sensitive content without leaving files", async () => {
  const { home, staging } = fixture();
  const source = join(home, "config");
  writeFileSync(source, "0123456789");
  const tight = new CaptureBudget({ ...DEFAULT_CAPTURE_LIMITS, maxBackupBytes: 4 });
  tight.beginPhase();
  expect(await stageBoundedContent(source, { budget: tight }, staging)).toBeUndefined();
  expect(await stageBoundedContent(source, { maxBytes: 4 }, staging)).toBeUndefined();
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, ".ssh", "id_ed25519"), "secret");
  expect(await stageBackupContent(join(home, ".ssh", "id_ed25519"), {}, staging)).toBeUndefined();
  const original = CaptureBudget.prototype.consume;
  let grown = false;
  CaptureBudget.prototype.consume = function (...args: Parameters<CaptureBudget["consume"]>) {
    // The first consumed chunk has already been copied from the pinned descriptor.
    if (!grown) {
      grown = true;
      appendFileSync(source, "grew during staging");
    }
    return original.apply(this, args);
  };
  try {
    expect(await stageBoundedContent(source, {}, staging)).toBeUndefined();
  } finally {
    CaptureBudget.prototype.consume = original;
  }
  expect(staged(staging)).toEqual([]);
});

test("publication re-hashes the staged object and refuses a corrupted or misplaced stage", async () => {
  const { home, store, staging } = fixture();
  const source = join(home, "config");
  writeFileSync(source, "original");
  const image = (await stageBoundedContent(source, {}, staging))!;
  writeFileSync(image.staged, "tampered");
  chmodSync(image.staged, 0o600);
  await expect(store.putBlobs([image])).rejects.toThrow("does not match its content address");
  expect(existsSync(join(store.objectsDir, image.id))).toBe(false);
  expect(staged(store.objectsDir)).toEqual([]);
  const outside = { ...image, staged: join(home, "staged-1-00000000-0000-0000-0000-000000000000.tmp") };
  writeFileSync(outside.staged, "original");
  await expect(store.putBlobs([outside])).rejects.toThrow("outside private blob staging");
  expect(readFileSync(outside.staged, "utf8")).toBe("original");
});

test("publication counts staged bytes once against the store limit", async () => {
  const { home, store, staging } = fixture({ maxStoreBytes: 12 });
  writeFileSync(join(home, "a"), "first-blob");
  writeFileSync(join(home, "b"), "second-blob");
  const first = (await stageBoundedContent(join(home, "a"), {}, staging))!;
  expect(await store.putBlobs([first])).toEqual([{ id: first.id, size: first.size }]);
  const second = (await stageBoundedContent(join(home, "b"), {}, staging))!;
  await expect(store.putBlobs([second])).rejects.toBeInstanceOf(CaptureBudgetError);
  expect(readFileSync(join(store.objectsDir, first.id), "utf8")).toBe("first-blob");
  expect(staged(store.objectsDir)).toEqual([]);
});

test("a baseline with staging keeps no before-image bytes in memory and abandoned stages are discarded", async () => {
  const { home, store, staging } = fixture();
  const scope = join(home, "scope");
  mkdirSync(scope);
  writeFileSync(join(scope, "one"), "one");
  writeFileSync(join(scope, "same"), "one");
  writeFileSync(join(scope, "two"), "two");
  const { beforeImages } = await captureBaseline([scope], { home, staging, backups: { enabled: true, sizeLimitBytes: 1024 } });
  expect([...beforeImages.values()].every((image) => !(image instanceof Uint8Array))).toBe(true);
  expect([...beforeImages.keys()].sort()).toEqual([sha("one"), sha("two")].sort());
  expect(staged(staging)).toHaveLength(2);
  writeFileSync(join(staging, "staged-999999-00000000-0000-0000-0000-000000000000.tmp"), "other process");
  store.discardStagedBeforeImages();
  expect(staged(staging)).toEqual(["staged-999999-00000000-0000-0000-0000-000000000000.tmp"]);
});
