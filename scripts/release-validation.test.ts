import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("tag validation rejects malformed, off-main, and mismatched release checkouts", () => {
  const root = mkdtempSync(join(tmpdir(), "tret-release-tag-"));
  const validation = join(import.meta.dir, "validate-release.sh");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "test@example.com" },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const validate = (tag: string) => Bun.spawnSync(["bash", validation, tag], { cwd: root, stderr: "pipe" });
  try {
    git("init", "-q", "-b", "main");
    const emptyTree = git("mktree");
    const main = git("commit-tree", emptyTree, "-m", "main fixture");
    const other = git("commit-tree", emptyTree, "-m", "off-main fixture");
    git("update-ref", "refs/remotes/origin/main", main);
    git("update-ref", "refs/heads/main", main);
    git("update-ref", "refs/tags/v1.2.3", main);
    git("update-ref", "refs/tags/v1.2.4", other);
    expect(validate("v1.2.3").exitCode).toBe(0);
    expect(validate("v1.2.3$(touch fixture)").stderr.toString()).toContain("invalid release tag");
    expect(validate("v01.2.3").exitCode).toBe(1);
    expect(validate("v1.2.3-01").stderr.toString()).toContain("invalid release tag");
    expect(validate("v1.2.4").stderr.toString()).toContain("checkout differ");
    git("update-ref", "refs/heads/main", other);
    expect(validate("v1.2.4").stderr.toString()).toContain("outside origin/main");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release verification rejects a valid archive checksum when the raw binary differs", async () => {
  const root = mkdtempSync(join(tmpdir(), "tret-release-archive-"));
  try {
    const assets: string[] = [];
    for (const target of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]) {
      const staging = join(root, target);
      mkdirSync(staging);
      const binary = `tret-${target}`;
      writeFileSync(join(staging, "tret"), "compiled fixture");
      writeFileSync(join(root, binary), "compiled fixture");
      const members = ["tret"];
      assets.push(binary, binary + ".tar.gz");
      if (target.startsWith("linux-")) {
        writeFileSync(join(staging, "tret-fanotify"), "helper fixture");
        writeFileSync(join(root, `tret-fanotify-${target}`), "helper fixture");
        members.push("tret-fanotify");
        assets.push(`tret-fanotify-${target}`);
      }
      const tar = Bun.spawnSync(["tar", "-czf", join(root, binary + ".tar.gz"), "-C", staging, ...members]);
      expect(tar.exitCode).toBe(0);
    }
    const checksum = async () => {
      const lines = await Promise.all(assets.map(async (name) =>
        `${new Bun.CryptoHasher("sha256").update(await Bun.file(join(root, name)).arrayBuffer()).digest("hex")}  ${name}`));
      writeFileSync(join(root, "checksums.txt"), lines.join("\n") + "\n");
    };
    const verify = () => Bun.spawnSync(["bash", join(import.meta.dir, "verify-release.sh"), root], { stderr: "pipe" });
    await checksum();
    expect(verify().exitCode).toBe(0);
    writeFileSync(join(root, "tret-linux-arm64"), "different raw bytes");
    await checksum();
    const rejected = verify();
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr.toString()).toContain("archive and raw asset differ");
    writeFileSync(join(root, "tret-linux-arm64"), "compiled fixture");
    const staging = join(root, "linux-arm64");
    rmSync(join(staging, "tret"));
    symlinkSync("tret-fanotify", join(staging, "tret"));
    expect(Bun.spawnSync(["tar", "-czf", join(root, "tret-linux-arm64.tar.gz"), "-C", staging, "tret", "tret-fanotify"]).exitCode).toBe(0);
    await checksum();
    const link = verify();
    expect(link.exitCode).toBe(1);
    expect(link.stderr.toString()).toContain("non-regular archive member");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
