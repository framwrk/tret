import { type CleanupApproval, cleanupSnapshot } from "./cleanup-authority";
import { type NativeActionReceipt, applyNativeAction } from "./native-action";
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { NativeDirectory } from "./native-filesystem";
import { join } from "node:path";
import { tmpdir } from "node:os";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tret-native-action-"));
  roots.push(root);
  return root;
}
function approval(path: string, action: "remove" | "restore"): CleanupApproval {
  return { action, approvedAt: new Date().toISOString(), current: cleanupSnapshot(path) };
}

test("an approved removal and a byte/mode restore use durable action cursors", async () => {
  const root = fixture();
  const path = join(root, "file");
  writeFileSync(path, "installed");
  const steps: string[] = [];
  await applyNativeAction({
    approval: approval(path, "remove"),
    checkpoint: async (receipt) => {
      steps.push(receipt.step);
    },
  });
  expect(existsSync(path)).toBe(false);
  expect(steps).toEqual(["prepared", "staged", "quarantined", "committed", "finished"]);
  writeFileSync(path, "after");
  await applyNativeAction({
    approval: approval(path, "restore"),
    bytes: new TextEncoder().encode("before"),
    mode: 0o640,
    checkpoint: async () => {},
  });
  expect(readFileSync(path, "utf8")).toBe("before");
  expect(cleanupSnapshot(path).node?.mode).toBe(0o640);
});

test("a replacement captured in the rename race is verified and rolled back without deletion", async () => {
  const root = fixture();
  const path = join(root, "file");
  writeFileSync(path, "approved");
  const selected = approval(path, "remove");
  const originalMove = NativeDirectory.prototype.moveExclusive;
  let swapped = false;
  NativeDirectory.prototype.moveExclusive = function (name, destination, target) {
    if (!swapped && name === "file" && target === "original") {
      swapped = true;
      renameSync(path, join(root, "approved-moved-aside"));
      writeFileSync(path, "unrelated sentinel");
    }
    return originalMove.call(this, name, destination, target);
  };
  try {
    await expect(applyNativeAction({ approval: selected, checkpoint: async () => {} })).rejects.toThrow(
      "differs from the approved object",
    );
    expect(readFileSync(path, "utf8")).toBe("unrelated sentinel");
    expect(readFileSync(join(root, "approved-moved-aside"), "utf8")).toBe("approved");
  } finally {
    NativeDirectory.prototype.moveExclusive = originalMove;
  }
});

test("a concurrently reoccupied restore path and the captured old file both survive", async () => {
  const root = fixture();
  const path = join(root, "file");
  writeFileSync(path, "installed");
  let last: NativeActionReceipt | undefined;
  await expect(
    applyNativeAction({
      approval: approval(path, "restore"),
      bytes: new TextEncoder().encode("before"),
      checkpoint: async (receipt) => {
        last = receipt;
        if (receipt.step === "quarantined") writeFileSync(path, "new user work");
      },
    }),
  ).rejects.toThrow("exclusive");
  expect(readFileSync(path, "utf8")).toBe("new user work");
  expect(last?.step).toBe("retained");
  expect(readFileSync(join(root, last!.stageName, "original"), "utf8")).toBe("installed");
});

test("new directory children and parent permission substitutions are preserved", async () => {
  const root = fixture();
  const path = join(root, "directory");
  mkdirSync(path);
  const selected = approval(path, "remove");
  writeFileSync(join(path, "new-user-file"), "keep");
  await expect(applyNativeAction({ approval: selected, checkpoint: async () => {} })).rejects.toThrow("removal refused");
  expect(readFileSync(join(path, "new-user-file"), "utf8")).toBe("keep");
  const file = join(root, "file");
  writeFileSync(file, "keep");
  const original = approval(file, "remove");
  chmodSync(root, 0o750);
  await expect(applyNativeAction({ approval: original, checkpoint: async () => {} })).rejects.toThrow(
    "parent directory changed",
  );
  expect(readFileSync(file, "utf8")).toBe("keep");
});

test("an ancestor swap during application preserves the new namespace and reports a partial action", async () => {
  const root = fixture();
  const parent = join(root, "parent");
  const unrelated = join(root, "unrelated");
  mkdirSync(parent);
  mkdirSync(unrelated);
  const path = join(parent, "file");
  writeFileSync(path, "approved");
  writeFileSync(join(unrelated, "file"), "keep sentinel");
  await expect(
    applyNativeAction({
      approval: approval(path, "remove"),
      checkpoint: async (receipt) => {
        if (receipt.step === "quarantined") {
          renameSync(parent, join(root, "moved-parent"));
          symlinkSync(unrelated, parent);
        }
      },
    }),
  ).rejects.toThrow("ancestor namespace changed");
  expect(readFileSync(join(unrelated, "file"), "utf8")).toBe("keep sentinel");
  expect(readFileSync(join(root, "moved-parent", "file"), "utf8")).toBe("approved");
});

test.each([false, true])("recovery after SIGKILL verifies an already committed restore (later edit: %s)", async (edit) => {
  const root = fixture();
  const path = join(root, "file");
  writeFileSync(path, "installed");
  const selected = approval(path, "restore");
  const receiptPath = join(root, "receipt.json");
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
    import { applyNativeAction } from ${JSON.stringify(new URL("./native-action.ts", import.meta.url).pathname)};
    import { writeFileAtomic } from ${JSON.stringify(new URL("./atomic.ts", import.meta.url).pathname)};
    await applyNativeAction({
      approval: ${JSON.stringify(selected)}, bytes: new TextEncoder().encode("before"),
      checkpoint: async (receipt) => {
        if (receipt.step === "committed") process.kill(process.pid, "SIGKILL");
        writeFileAtomic(${JSON.stringify(receiptPath)}, JSON.stringify(receipt), 0o600);
      },
    });
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
  const cursor: NativeActionReceipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  expect(cursor.step).toBe("replacement-staged");
  expect(readFileSync(path, "utf8")).toBe("before");
  if (edit) writeFileSync(path, "newer user edit");
  const work = applyNativeAction({
    approval: selected,
    bytes: new TextEncoder().encode("before"),
    resume: cursor,
    checkpoint: async () => {},
  });
  if (edit) {
    await expect(work).rejects.toThrow("postcondition changed");
    expect(readFileSync(path, "utf8")).toBe("newer user edit");
    expect(readFileSync(join(root, cursor.stageName, "original"), "utf8")).toBe("installed");
  } else {
    expect((await work).step).toBe("finished");
    expect(readFileSync(path, "utf8")).toBe("before");
  }
});

test("a substituted staging directory is preserved at cleanup", async () => {
  const root = fixture();
  const path = join(root, "file");
  writeFileSync(path, "approved");
  let stage = "";
  await expect(applyNativeAction({
    approval: approval(path, "remove"),
    checkpoint: async (receipt) => {
      if (receipt.step !== "finished") return;
      stage = join(root, receipt.stageName);
      renameSync(stage, join(root, "original-stage"));
      mkdirSync(stage);
    },
  })).rejects.toThrow("private staging name was substituted");
  expect(existsSync(stage)).toBe(true);
});

test.skipIf(process.platform !== "linux" || !existsSync("/dev/shm"))(
  "moving an ancestor onto a different device invalidates restoration approval",
  async () => {
    const root = fixture();
    const outside = mkdtempSync("/dev/shm/tret-native-action-");
    roots.push(outside);
    const parent = join(root, "parent");
    mkdirSync(parent);
    const path = join(parent, "file");
    writeFileSync(path, "approved");
    writeFileSync(join(outside, "file"), "unrelated");
    expect(statSync(parent, { bigint: true }).dev).not.toBe(statSync(outside, { bigint: true }).dev);
    const decision = approval(path, "restore");
    renameSync(parent, join(root, "old-parent"));
    symlinkSync(outside, parent);
    await expect(applyNativeAction({
      approval: decision, bytes: new TextEncoder().encode("prior"), checkpoint: async () => {},
    })).rejects.toThrow("approved parent directory changed");
    expect(readFileSync(join(outside, "file"), "utf8")).toBe("unrelated");
    expect(readFileSync(join(root, "old-parent", "file"), "utf8")).toBe("approved");
  },
);

test("a removed symlink and an empty directory are recreated from recorded metadata", async () => {
  const root = fixture();
  const link = join(root, "link");
  const directory = join(root, "dir");
  const steps: string[] = [];
  await applyNativeAction({
    approval: approval(link, "restore"),
    source: { kind: "symlink", target: "../elsewhere/tool" },
    checkpoint: async (receipt) => {
      steps.push(receipt.step);
    },
  });
  expect(readlinkSync(link)).toBe("../elsewhere/tool");
  expect(steps).toEqual(["prepared", "staged", "quarantined", "replacement-staged", "committed", "finished"]);
  await applyNativeAction({
    approval: approval(directory, "restore"),
    source: { kind: "directory", mode: 0o751 },
    checkpoint: async () => {},
  });
  expect(statSync(directory).isDirectory()).toBe(true);
  expect(statSync(directory).mode & 0o7777).toBe(0o751);
  expect(readdirSync(root).sort()).toEqual(["dir", "link"]);
});

test("a node-type replacement restores the original kind and removes only the approved object", async () => {
  const root = fixture();
  const path = join(root, "conf");
  symlinkSync("/installed/target", path);
  await applyNativeAction({
    approval: approval(path, "restore"),
    source: { kind: "file", bytes: new TextEncoder().encode("before"), mode: 0o600 },
    checkpoint: async () => {},
  });
  expect(lstatSync(path).isFile()).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("before");
  writeFileSync(path, "installed file");
  await applyNativeAction({
    approval: approval(path, "restore"),
    source: { kind: "symlink", target: "/original/target" },
    checkpoint: async () => {},
  });
  expect(readlinkSync(path)).toBe("/original/target");
  expect(readdirSync(root)).toEqual(["conf"]);
});

test("a directory is never replaced; only its mode is restored in place", async () => {
  const root = fixture();
  const path = join(root, "dir");
  mkdirSync(path);
  writeFileSync(join(path, "user-data"), "keep");
  chmodSync(path, 0o777);
  await expect(
    applyNativeAction({ approval: approval(path, "restore"), source: { kind: "symlink", target: "/x" }, checkpoint: async () => {} }),
  ).rejects.toThrow("unsupported");
  const { ino } = statSync(path);
  const steps: string[] = [];
  await applyNativeAction({
    approval: approval(path, "restore"),
    source: { kind: "mode", mode: 0o700 },
    checkpoint: async (receipt) => {
      steps.push(receipt.step);
    },
  });
  expect(statSync(path).mode & 0o7777).toBe(0o700);
  expect(statSync(path).ino).toBe(ino);
  expect(readFileSync(join(path, "user-data"), "utf8")).toBe("keep");
  expect(steps).toEqual(["prepared", "committed", "finished"]);
});

test("a mode restore refuses changed content and resumes idempotently after the change", async () => {
  const root = fixture();
  const path = join(root, "script");
  writeFileSync(path, "same");
  chmodSync(path, 0o755);
  const selected = approval(path, "restore");
  let cursor: NativeActionReceipt | undefined;
  const originalChmod = NativeDirectory.prototype.chmodExact;
  NativeDirectory.prototype.chmodExact = function (name, expected, mode) {
    const changed = originalChmod.call(this, name, expected, mode);
    throw Object.assign(new Error("simulated crash after chmod"), { changed });
  };
  try {
    await expect(
      applyNativeAction({ approval: selected, source: { kind: "mode", mode: 0o644 }, checkpoint: async (receipt) => {
        if (receipt.step === "prepared") cursor = receipt;
      } }),
    ).rejects.toThrow("simulated crash");
  } finally {
    NativeDirectory.prototype.chmodExact = originalChmod;
  }
  expect(statSync(path).mode & 0o7777).toBe(0o644);
  await applyNativeAction({ approval: selected, source: { kind: "mode", mode: 0o644 }, resume: cursor, checkpoint: async () => {} });
  expect(statSync(path).mode & 0o7777).toBe(0o644);
  chmodSync(path, 0o755);
  writeFileSync(path, "edited");
  await expect(
    applyNativeAction({ approval: selected, source: { kind: "mode", mode: 0o644 }, checkpoint: async () => {} }),
  ).rejects.toThrow();
  expect(statSync(path).mode & 0o7777).toBe(0o755);
  expect(readFileSync(path, "utf8")).toBe("edited");
});
