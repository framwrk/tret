import { StraceTracer, unrecognizedStraceSyscalls } from "./tracer";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { straceTraceSet } from "./strace";
import { tmpdir } from "node:os";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fakeStrace(body: string): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), "tret-strace-compat-"));
  roots.push(root);
  const path = join(root, "strace.sh");
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { root, path };
}

/** Mirrors strace < 6.5, which rejects the whole `-e trace=` set over one unknown name. */
const OLD_STRACE = `case "$*" in *fchmodat2*) echo "strace: invalid system call 'fchmodat2'" >&2; exit 1;; esac
exit 0`;

test("the probe reports fchmodat2 only when strace rejects it as an unknown system call", () => {
  expect(unrecognizedStraceSyscalls(fakeStrace(OLD_STRACE).path)).toEqual(["fchmodat2"]);
  expect(unrecognizedStraceSyscalls(fakeStrace("exit 0").path)).toEqual([]);
  expect(unrecognizedStraceSyscalls(fakeStrace('echo "strace: something else" >&2; exit 1').path)).toEqual([]);
  expect(unrecognizedStraceSyscalls(join(tmpdir(), "tret-no-such-strace"))).toEqual([]);
});

test("the trace set drops only the omitted names", () => {
  const calls = straceTraceSet(["fchmodat2"]).split(",");
  expect(calls).not.toContain("fchmodat2");
  expect(calls).toContain("fchmodat");
  expect(calls.length).toBe(straceTraceSet().split(",").length - 1);
});

test("names missing on some architectures are requested so strace can skip them, without a probe or a loss", () => {
  const legacy = ["utime", "utimes", "futimesat", "utimensat_time64", "mmap2", "sendfile64"];
  const calls = straceTraceSet().split(",");
  expect(calls.filter((name) => name.startsWith("?")).sort()).toEqual(legacy.map((name) => `?${name}`).sort());
  // A strace that knows none of them, as on an architecture without these calls.
  const rejectsLegacy = fakeStrace(`for name in ${legacy.join(" ")}; do
  case ",\${2#trace=}," in *",$name,"*) echo "strace: invalid system call '$name'" >&2; exit 1;; esac
done`.replaceAll("\\$", "$"));
  expect(Bun.spawnSync([rejectsLegacy.path, "-e", "trace=open,utime"]).exitCode).toBe(1);
  expect(Bun.spawnSync([rejectsLegacy.path, "-e", `trace=${straceTraceSet()}`]).exitCode).toBe(0);
  const omittedSyscalls = unrecognizedStraceSyscalls(rejectsLegacy.path);
  expect(omittedSyscalls).toEqual([]);
  expect(new StraceTracer({ pid: process.pid, roots: ["/scope"] }, { omittedSyscalls }).losses()).toEqual([]);
});

test("an omitted syscall stays out of the strace arguments and is reported as a capture loss", async () => {
  const { root, path } = fakeStrace(`printf '%s\\n' "$@" > "$HOME/trace-args"`);
  const tracer = new StraceTracer({ pid: process.pid, roots: ["/scope"] }, { stracePath: path, env: { HOME: root }, omittedSyscalls: ["fchmodat2"] });
  try {
    await tracer.attachProcess();
    const deadline = performance.now() + 2500;
    while ((await tracer.status()).active && performance.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const args = readFileSync(join(root, "trace-args"), "utf8").split("\n");
    const calls = args.find((value) => value.startsWith("trace="))!.slice(6).split(",");
    expect(calls).not.toContain("fchmodat2");
    expect(calls).toContain("fchmodat");
    expect(tracer.losses()).toContain("installed strace does not recognize fchmodat2; changes made through it are not observed");
  } finally {
    await tracer.stop();
  }
});

test("a launch refusal names strace's own error", async () => {
  const { path } = fakeStrace(OLD_STRACE);
  const tracer = new StraceTracer({ pid: process.pid, roots: ["/scope"] }, { stracePath: path, command: { program: "/bin/true", args: [] } });
  try {
    await expect(tracer.attachProcess()).rejects.toThrow("strace child attachment was not confirmed: strace: invalid system call 'fchmodat2'");
  } finally {
    await tracer.stop();
  }
});
