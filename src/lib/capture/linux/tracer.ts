import { ChildLaunch, capTracerAudit } from "./child-launch";
import type { TracerRecord, TracerResult } from "./raw";
import { mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import type { AbsolutePath } from "../../../types";
import { CaptureBudget } from "../budget";
import type { CaptureCommand } from "../backend";
import { StraceStreamParser } from "./strace";
import { constants } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { writeFileExclusive } from "../../atomic";

/**
 * An attached Linux observation mechanism. The backend depends only on this seam, so the strace
 * (unprivileged ptrace) tracer, the privileged fanotify helper, and a test double are
 * interchangeable (plan section 8, D7).
 */
export interface LinuxTracer {
  /** Identifier stored in `record.capture.backend`. */
  readonly name: string;
  /** Parses the tracer's captured output into records. */
  records(): Promise<TracerResult>;
  /** Live prefix without finalizing dangling calls or caching the trace as closed. */
  checkpoint?(): Promise<TracerResult>;
  /** Reasons the tracer already knows coverage is incomplete (attach denied, uid transition, overflow). */
  losses(): string[];
  /** Whether the tracer is still attached as the window closes and how many descendants it sees. */
  status(): Promise<TracerStatus>;
  /** Kernel confirmation for mechanisms that can establish attachment, rather than child liveness. */
  isAttached?(): Promise<boolean>;
  runProgram?(): Promise<number>;
  /** Detaches and waits for the tracer to exit; safe to call more than once. */
  stop(): Promise<void>;
}

export type TracerStatus = {
  /** True while the tracer is still attached to live tracees. */
  active: boolean;
  /** Best-effort count of live descendants known to the tracer, when it can report one. */
  tracedDescendants: number;
};

/** Options every tracer needs to attach to one bounded install window. */
export type TracerAttachOptions = {
  budget?: CaptureBudget;
  /** Process id of the installer; its descendants are the attribution target. */
  pid: number;
  /** Absolute roots to observe; events outside them are dropped. */
  roots: AbsolutePath[];
};

/** Builds an attached tracer for one window; injected so tests can substitute a double. */
export type LinuxTracerFactory = (options: TracerAttachOptions) => Promise<LinuxTracer>;

// --- strace (unprivileged ptrace) -----------------------------------------------------------------

/**
 * Syscalls the strace tracer requests. The journal-relevant set is traced for attribution; the
 * "unsupported" set is traced so content/metadata changes the journal cannot represent are
 * reported instead of silently missed. `mmap` is filtered in the parser to shared writable
 * file-backed mappings only, so ordinary allocations do not flood the trace.
 *
 * Only genuine syscall names belong here: `strace` rejects the whole `-e trace=` set when any name
 * is unknown (a libc wrapper such as `mkfifo` is not one — FIFO creation arrives as `mknodat`).
 * `linux.smoke.test.ts` exercises this list against a real strace so an invalid name cannot ship.
 * Names in {@link OPTIONAL_STRACE_SYSCALLS} are newer than some supported strace releases; the
 * default tracer probes them and omits any the installed strace does not recognize.
 */
export const STRACE_TRACE_SET = [
  "chdir", "fchdir", "fork", "vfork", "clone", "clone3", "execve", "execveat", "fcntl",
  "open",
  "openat",
  "openat2",
  "creat",
  "write",
  "pwrite64",
  "writev",
  "pwritev",
  "pwritev2",
  "truncate",
  "ftruncate",
  "rename",
  "renameat",
  "renameat2",
  "unlink",
  "unlinkat",
  "chmod",
  "fchmod",
  "fchmodat",
  "fchmodat2",
  "symlink",
  "symlinkat",
  "mkdir",
  "mkdirat",
  "rmdir",
  "close",
  "close_range",
  "dup",
  "dup2",
  "dup3",
  "mmap",
  "sendfile",
  "copy_file_range",
  "splice",
  "msync",
  "io_uring_setup",
  "io_uring_enter",
  "fallocate",
  "chown",
  "lchown",
  "fchown",
  "fchownat",
  "setxattr",
  "lsetxattr",
  "fsetxattr",
  "removexattr",
  "lremovexattr",
  "fremovexattr",
  "utimensat",
  "setuid",
  "setgid",
  "setreuid",
  "setregid",
  "setresuid",
  "setresgid",
  "setfsuid",
  "setfsgid",
  "setgroups",
  "unshare",
  "setns",
  "chroot",
  "pivot_root",
  "mount",
  "umount2",
  "mknod",
  "mknodat",
  "link",
  "linkat",
].join(",");

/**
 * Trace-set names an older strace rejects (which aborts the whole `-e trace=` set): `fchmodat2`
 * arrived in strace 6.5 (Linux 6.6), while Debian 12 ships strace 6.1 and Ubuntu 22.04 ships 5.16.
 */
export const OPTIONAL_STRACE_SYSCALLS = ["fchmodat2"] as const;

/** The trace set without names the installed strace does not recognize. */
export function straceTraceSet(omitted: readonly string[] = []): string {
  if (omitted.length === 0) return STRACE_TRACE_SET;
  return STRACE_TRACE_SET.split(",").filter((name) => !omitted.includes(name)).join(",");
}

/**
 * Returns the {@link OPTIONAL_STRACE_SYSCALLS} the strace at `stracePath` rejects as unknown.
 * `-V` exits after option parsing, so this validates the name without tracing anything. Only an
 * explicit "invalid system call" rejection omits a name; any other failure is left for the real
 * attach to report.
 */
export function unrecognizedStraceSyscalls(stracePath: string): string[] {
  const unrecognized: string[] = [];
  for (const name of OPTIONAL_STRACE_SYSCALLS) {
    let probe;
    try {
      probe = Bun.spawnSync([stracePath, "-e", `trace=${name}`, "-V"], { stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 5000 });
    } catch {
      continue;
    }
    if (probe.exitCode !== 0 && probe.stderr.toString().includes(`invalid system call '${name}'`)) unrecognized.push(name);
  }
  return unrecognized;
}

export type StraceTracerOptions = {
  command?: CaptureCommand;
  /** Path to the `strace` binary; overridable so tests can use a fake tracer script. */
  stracePath?: string;
  /** Grace period to let strace detach on its own after the installer exits. */
  detachGraceMs?: number;
  /** Working directory used to resolve relative paths strace did not annotate with a `-y` path. */
  cwd?: AbsolutePath;
  /** Extra environment for the spawned tracer; injected so tests can run a hermetic fake tracer. */
  env?: Record<string, string>;
  /** Trace-set names the installed strace does not recognize; omitted from the set and reported as losses. */
  omittedSyscalls?: readonly string[];
};

/**
 * Unprivileged ptrace tracer. It runs `strace -f -p <installer>` so it follows forked, double-forked
 * and `setsid` descendants for as long as they stay traceable. The deliberate blind spots are:
 * - a `setuid`/`setgid` `execve` makes a descendant non-dumpable and drops tracing (reported);
 * - attaching requires the tracer to be the parent or `ptrace_scope` to allow it (reported);
 * - paths relative to an unknown cwd, and fds inherited across an untraced fork, degrade to
 *   diagnostics rather than guessed attribution.
 */
export class StraceTracer implements LinuxTracer {
  readonly name = "linux-strace";
  private readonly options: StraceTracerOptions;
  private readonly attach: TracerAttachOptions;
  private child: ReturnType<typeof spawn> | undefined;
  private exit: Promise<void> | undefined;
  private outputDir: string | undefined;
  private outputFile: string | undefined;
  private stderr = "";
  private readonly lossReasons: string[] = [];
  private stopped = false;
  private cached: TracerResult | undefined;
  private readonly budget: CaptureBudget;
  private parser?: StraceStreamParser;
  private offset = 0;
  private launch?: ChildLaunch;
  private launcherPid?: number;
  private tracerExitCode?: number;
  private programExitCode?: number;
  private auditIdentity?: string;

  constructor(attach: TracerAttachOptions, options: StraceTracerOptions = {}) {
    this.attach = attach;
    this.options = options;
    this.budget = attach.budget ?? new CaptureBudget();
    for (const name of options.omittedSyscalls ?? [])
      this.lossReasons.push(`installed strace does not recognize ${name}; changes made through it are not observed`);
  }

  async attachProcess(): Promise<void> {
    this.outputDir = await mkdtemp(join(tmpdir(), "tret-strace-"));
    this.outputFile = join(this.outputDir, "trace");
    writeFileExclusive(this.outputFile, new Uint8Array(), 0o600);
    const args = [
      "-f", "-ttt", "-y", "-q", "-s", "0",
      "-e", `trace=${straceTraceSet(this.options.omittedSyscalls)}`,
      "-e", "raw=execve,execveat",
      "-o", this.outputFile,
    ];
    const env = this.options.env === undefined ? process.env : { ...process.env, ...this.options.env };
    const strace = this.options.stracePath ?? "strace";
    if (this.options.command) {
      this.launch = new ChildLaunch(strace, [...args, "-I", "2"], this.options.command, env);
    }
    const limit = Math.floor(this.budget.limits.maxAuditBytes / 1024);
    const child = this.launch?.child ?? spawn("/bin/sh", ["-c", 'requested=$1; shift; inherited=$(ulimit -S -f) || exit 125; case "$inherited" in unlimited) ;; *[!0-9]*|"") exit 125;; *) if [ "$inherited" -lt "$requested" ]; then requested=$inherited; fi;; esac; ulimit -S -f "$requested" || exit 125; exec "$@"', "tret-strace-budget", String(limit), strace, ...args, "-p", String(this.attach.pid)], {
      stdio: ["ignore", "ignore", "pipe"], env,
    });
    this.child = child;
    child.stderr?.on("data", (chunk: Buffer) => {
      const remaining = Math.min(64 * 1024, this.budget.limits.maxAuditBytes) - Buffer.byteLength(this.stderr);
      this.stderr += chunk.subarray(0, Math.max(0, remaining)).toString();
      if (chunk.byteLength > remaining && this.lossReasons.length < 32) this.lossReasons.push("strace audit diagnostics exceeded their byte limit");
    });
    this.exit = new Promise<void>((resolve) => {
      child.once(this.launch ? "exit" : "close", (code, signal) => {
        if (this.launch && code !== null) this.tracerExitCode = code;
        else if (signal || (code !== null && code !== 0)) this.lossReasons.push(`strace audit writer exited: ${signal ?? code}`);
        resolve();
      });
      child.once("error", (error) => {
        this.lossReasons.push(`strace could not start: ${error.message}`);
        resolve();
      });
    });
    if (this.launch) {
      this.launcherPid = await this.launch.waitForReady(5000);
      if (!await this.isAttached() || child.pid === undefined) {
        const reason = this.stderr.split("\n").map((line) => line.trim()).find((line) => line.length > 0)?.slice(0, 512);
        throw new Error(`strace child attachment was not confirmed${reason ? `: ${reason}` : ""}`);
      }
      capTracerAudit(child.pid, this.budget.limits.maxAuditBytes);
      const size = (await stat(this.outputFile)).size;
      if (size >= this.budget.limits.maxAuditBytes) this.budget.consume("auditBytes", size + 1);
    }
    this.parser = new StraceStreamParser({ cwd: this.options.cwd, roots: this.attach.roots, rootPid: this.launcherPid ?? this.attach.pid, budget: this.budget,
      excludedRoots: [...new Set([this.outputDir, await realpath(this.outputDir)])] });
  }

  runProgram = async (): Promise<number> => {
    const status = await this.launch?.run();
    if (status === undefined) {
      this.lossReasons.push("traced launcher did not report a foreground exit status");
      return 1;
    }
    this.programExitCode = status;
    return status;
  };

  async records(): Promise<TracerResult> {
    if (!this.stopped && this.child && !this.isAlive() && this.cached === undefined) this.cached = await this.collect(true);
    if (!this.stopped) return this.cached ?? this.checkpoint();
    return this.cached ?? { records: [], unsupported: [], diagnostics: ["strace close did not retain a final trace"] };
  }

  async checkpoint(): Promise<TracerResult> { return this.cached ?? this.collect(false); }

  /** Reads and parses the trace and folds any strace stderr into loss reasons. */
  private async collect(final: boolean): Promise<TracerResult> {
    if (this.outputFile === undefined || !this.parser) return { records: [], unsupported: [], diagnostics: ["strace never attached"] };
    let file;
    try {
      file = await open(this.outputFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const node = await file.stat();
      const identity = `${node.dev}:${node.ino}`;
      if (!node.isFile() || node.nlink !== 1 || (this.auditIdentity !== undefined && this.auditIdentity !== identity) || node.size < this.offset)
        throw new Error("audit file identity or append-only cursor changed");
      this.auditIdentity = identity;
      const limit = Math.min(node.size, this.budget.limits.maxAuditBytes);
      const bytes = Buffer.alloc(64 * 1024);
      while (this.offset < limit) {
        this.budget.check();
        const { bytesRead } = await file.read(bytes, 0, Math.min(bytes.length, limit - this.offset), this.offset);
        if (!bytesRead) throw new Error("audit file truncated during prefix read");
        this.offset += bytesRead;
        this.parser.write(bytes.subarray(0, bytesRead));
      }
      if (node.size > this.budget.limits.maxAuditBytes) this.budget.consume("auditBytes", node.size);
      if (this.launch && node.size === this.budget.limits.maxAuditBytes)
        this.budget.note("strace audit reached its file size limit");
    } catch (error) {
      if (this.lossReasons.length < 32) this.lossReasons.push(`strace audit read failed: ${String(error).slice(0, 1024)}`);
      if (final) this.cached = this.parser.finish();
      throw error;
    } finally { await file?.close(); }
    for (const line of this.stderr.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const reason = trimmed.slice(0, 1024);
      if (this.lossReasons.length < 32 && !this.lossReasons.includes(reason) && (looksLikeTraceLoss(trimmed) || trimmed.startsWith("strace:"))) this.lossReasons.push(reason);
    }
    if (!final) return this.parser.snapshot();
    const result = this.parser.finish();
    if (this.programExitCode !== undefined && !this.parser.rootExitObserved())
      this.lossReasons.push("trace ended without observing the launcher exit; final coverage remains unknown");
    return result;
  }

  losses(): string[] {
    if (this.tracerExitCode !== undefined && this.tracerExitCode !== 0 && this.tracerExitCode !== this.programExitCode)
      return dedupe([...this.lossReasons, `strace audit writer exited: ${this.tracerExitCode}`]);
    return dedupe(this.lossReasons);
  }

  async status(): Promise<TracerStatus> {
    return { active: this.isAlive(), tracedDescendants: 0 };
  }

  async isAttached(): Promise<boolean> {
    if (this.launch) return this.launcherPid !== undefined && this.launch.attached(this.launcherPid);
    if (!this.isAlive() || this.child?.pid === undefined) return false;
    // procfs status reports size zero despite returning text; read a bounded prefix directly.
    let file;
    try {
      file = await open(`/proc/${this.attach.pid}/status`, "r");
      const bytes = Buffer.alloc(4096);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      return Number(/^TracerPid:\s*(\d+)/m.exec(bytes.subarray(0, bytesRead).toString())?.[1]) === this.child.pid;
    } catch { return false; }
    finally { await file?.close(); }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.launch?.cancel();
    const child = this.child;
    if (child && this.isAlive()) {
      // SIGINT makes strace detach from every tracee and exit cleanly.
      child.kill("SIGINT");
      await this.waitOrKill(child, this.options.detachGraceMs ?? 250);
    }
    await this.exit;
    // Parse before removing the output directory so `records()` stays usable after `stop()`.
    try { if (this.cached === undefined) this.cached = await this.collect(true); }
    finally {
      this.launch?.close();
      if (this.outputDir !== undefined) await rm(this.outputDir, { recursive: true, force: true });
    }
  }

  private isAlive(): boolean {
    return this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null;
  }

  private async waitOrKill(child: ReturnType<typeof spawn>, graceMs: number): Promise<void> {
    const exited = await Promise.race([this.exit?.then(() => true), delay(graceMs).then(() => false)]);
    if (!exited) {
      child.kill("SIGKILL");
      await this.exit;
    }
  }
}

/** Starts a strace tracer for one window; used as the default `LinuxTracerFactory`. */
export async function attachStrace(attach: TracerAttachOptions, options: StraceTracerOptions = {}): Promise<LinuxTracer> {
  const tracer = new StraceTracer(attach, options);
  try {
    await tracer.attachProcess();
    return tracer;
  } catch (error) {
    try { await tracer.stop(); } catch { /* Preserve the startup failure. */ }
    throw error;
  }
}

// --- fanotify (privileged kernel helper) ---------------------------------------------------------

export type FanotifyTracerOptions = {
  /** Path to the `tret-fanotify` helper; overridable so tests can use a fake helper script. */
  helperPath?: string;
  /** Extra environment for the spawned helper; injected so tests can run a hermetic double. */
  env?: Record<string, string>;
};

/**
 * Privileged fanotify tracer. It spawns the `tret-fanotify` helper (see `helper/tret-fanotify.c`),
 * which takes `FAN_CLASS_NOTIF` marks on `--roots`, reports PID/pidfd per event, pairs
 * `FAN_MOVED_FROM`/`FAN_MOVED_TO`, and emits newline-delimited `TracerRecord` JSON. This path
 * requires `CAP_SYS_ADMIN` (or root) for PID reporting. The CLI never selects it; development code
 * must inject it explicitly and must not treat its observations as removal authority. It never
 * escalates (D8). Coverage gaps it reports: queue overflow,
 * network filesystems, and mounts it could not mark.
 */
export class FanotifyTracer implements LinuxTracer {
  readonly name = "linux-fanotify";
  private readonly options: FanotifyTracerOptions;
  private readonly attach: TracerAttachOptions;
  private child: ReturnType<typeof spawn> | undefined;
  private exit: Promise<void> | undefined;
  private readonly recordsOut: TracerRecord[] = [];
  private readonly unsupported = new Set<string>();
  private readonly diagnostics: string[] = [];
  private readonly lossReasons: string[] = [];
  private stopped = false;
  private reading: Promise<void> | undefined;
  private readonly budget: CaptureBudget;

  constructor(attach: TracerAttachOptions, options: FanotifyTracerOptions = {}) {
    this.attach = attach;
    this.options = options;
    this.budget = attach.budget ?? new CaptureBudget();
  }

  async attachProcess(): Promise<void> {
    const args = ["--pid", String(this.attach.pid), ...this.attach.roots.flatMap((root) => ["--root", root])];
    const child = spawn(this.options.helperPath ?? "tret-fanotify", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: this.options.env === undefined ? process.env : { ...process.env, ...this.options.env },
    });
    this.child = child;
    child.stderr?.on("data", (chunk: Buffer) => {
      try {
        this.budget.consume("auditBytes", chunk.byteLength);
        for (const line of chunk.toString().split("\n")) {
          const trimmed = line.trim();
          if (trimmed.length > 0 && this.lossReasons.length < 32) this.lossReasons.push(trimmed.slice(0, 1024));
        }
      } catch (error) { this.budget.note(String(error)); child.kill("SIGTERM"); }
    });
    this.reading = this.readStdout(child);
    this.exit = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.once("error", (error) => {
        this.lossReasons.push(`fanotify helper could not start: ${error.message}`);
        resolve();
      });
    });
  }

  private async readStdout(child: ReturnType<typeof spawn>): Promise<void> {
    if (!child.stdout) return;
    let pending = Buffer.alloc(0);
    try {
      for await (const chunk of child.stdout) {
        const bytes = Buffer.from(chunk);
        this.budget.consume("auditBytes", bytes.byteLength);
        pending = Buffer.concat([pending, bytes]);
        for (;;) {
          const end = pending.indexOf(10);
          if (end === -1) break;
          this.readLine(pending.subarray(0, end).toString());
          pending = pending.subarray(end + 1);
        }
      }
      if (pending.byteLength) this.readLine(pending.toString());
    } catch (error) {
      this.budget.note(String(error));
      if (this.lossReasons.length < 32) this.lossReasons.push(`fanotify audit stopped: ${String(error)}`);
      child.kill("SIGTERM");
    }
  }

  private readLine(line: string): void {
      this.budget.consume("auditLines", 1);
      this.budget.consume("metadataBytes", Buffer.byteLength(line) + 256);
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      if (trimmed.startsWith("@")) {
        // Helper control message, e.g. `@loss <reason>`.
        if (this.lossReasons.length < 32) this.lossReasons.push(trimmed.slice(1, 1025).trim());
        return;
      }
      try {
        const record = JSON.parse(trimmed) as TracerRecord;
        if (record.op === "unsupported") this.unsupported.add(record.syscall);
        this.recordsOut.push(record);
      } catch {
        if (this.diagnostics.length < 32) this.diagnostics.push(`fanotify helper emitted an unreadable line: ${trimmed.slice(0, 120)}`);
      }
  }

  async records(): Promise<TracerResult> {
    await this.reading;
    return {
      records: this.recordsOut.slice(),
      unsupported: [...this.unsupported].sort(),
      diagnostics: this.diagnostics.slice(),
    };
  }

  losses(): string[] {
    return dedupe(this.lossReasons);
  }

  async status(): Promise<TracerStatus> {
    return { active: this.isAlive(), tracedDescendants: 0 };
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const child = this.child;
    if (child && this.isAlive()) {
      child.kill("SIGTERM");
      await Promise.race([this.exit?.then(() => true), delay(500).then(() => false)]);
      if (this.isAlive()) child.kill("SIGKILL");
    }
    await this.exit;
    await this.reading;
  }

  private isAlive(): boolean {
    return this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null;
  }
}

/** Starts a fanotify tracer for one window. */
export async function attachFanotify(attach: TracerAttachOptions, options: FanotifyTracerOptions = {}): Promise<LinuxTracer> {
  const tracer = new FanotifyTracer(attach, options);
  await tracer.attachProcess();
  return tracer;
}

// --- helpers --------------------------------------------------------------------------------------

function looksLikeTraceLoss(line: string): boolean {
  return (
    line.includes("Could not attach") ||
    line.includes("Operation not permitted") ||
    line.includes("ptrace") ||
    line.includes("setuid") ||
    line.includes("+++ killed by") ||
    line.includes("lost")
  );
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
