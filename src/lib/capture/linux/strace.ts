import { CaptureBudget, CaptureBudgetError } from "../budget";
import type { TracerRecord, TracerResult } from "./raw";
import { inRoots, normalizeAbsolutePath } from "./paths";
import type { AbsolutePath } from "../../../types";

/**
 * Pure parser for `strace` output (`-f -ttt -y -o <file>`, one line per syscall). It turns syscall
 * lines into `TracerRecord`s; `reconstruct.ts` then inspects the filesystem for before/after
 * metadata. Parsing is separated from spawning so the exact same code is exercised on hosts without
 * a Linux ptrace tracer (plan section 8, phase 4 conformance tests).
 *
 * Coverage caveats the parser reports instead of hiding:
 * - A relative path is resolved against the `-y` annotation strace printed for its dirfd — including
 *   `AT_FDCWD</dir>`, which pins the tracee's working directory at that syscall. Only when strace
 *   printed no usable annotation does the parser use observed process/descriptor state; a relative path
 *   with no known directory at all is dropped with a diagnostic.
 * - Unknown fds in `write`-family calls become a diagnostic (the fd map is reset when strace cannot
 *   report an `open` we parsed, for example a write inherited across a `fork` we did not trace).
 * - Syscalls that can change content or metadata in a way the journal cannot represent (`mmap`
 *   `PROT_WRITE`, `sendfile`, `copy_file_range`, `fallocate`, xattr, chown, timestamps, hard links) are reported
 *   as `unsupported` so completeness is lowered rather than overstated.
 */

/** Options that affect relative-path resolution and which syscalls are considered in scope. */
export type ParseStraceOptions = {
  budget?: CaptureBudget;
  /**
   * Initial cwd of the attached root process. Children require observed inheritance; unknown
   * numeric directory descriptors never fall back to cwd. A `-y` annotation always wins.
   */
  cwd?: AbsolutePath;
  rootPid?: number;
  /**
   * Only records whose path falls under one of these roots after lexical `.`/`..` normalization are
   * kept. Empty or omitted means "keep everything", which the backend uses when it wants to
   * attribute the whole traced tree. The filter is lexical; `reconstruct.ts` resolves symlinked
   * components against the real filesystem before a path is recorded.
   */
  roots?: AbsolutePath[];
  /** Tracer-owned raw staging never becomes installer payload, including with broad /tmp roots. */
  excludedRoots?: AbsolutePath[];
};

export function parseStraceOutput(text: string, options: ParseStraceOptions = {}): TracerResult {
  const stream = new StraceStreamParser(options);
  stream.write(Buffer.from(text));
  return stream.finish();
}

/** Append-only parser: partial lines, UTF8, unfinished calls and descriptor maps survive checkpoints. */
export class StraceStreamParser {
  private readonly parser: StraceParser;
  private readonly budget: CaptureBudget;
  private readonly decoder = new TextDecoder();
  private pending = "";
  private failed = false;
  constructor(options: ParseStraceOptions = {}) {
    this.budget = options.budget ?? new CaptureBudget();
    this.budget.ensurePhase();
    this.parser = new StraceParser({ ...options, budget: this.budget });
  }
  write(bytes: Uint8Array): void {
    if (this.failed) return;
    this.consume(() => {
      this.budget.consume("auditBytes", bytes.byteLength);
      this.pending += this.decoder.decode(bytes, { stream: true });
      let end;
      while ((end = this.pending.indexOf("\n")) !== -1) {
        const line = this.pending.slice(0, end);
        this.pending = this.pending.slice(end + 1);
        this.parser.feed(line);
      }
    });
  }
  snapshot(): TracerResult { return this.parser.result(); }
  rootExitObserved(): boolean { return this.parser.rootExited; }
  finish(): TracerResult {
    this.consume(() => {
      this.pending += this.decoder.decode();
      if (this.pending) this.parser.feed(this.pending);
      this.pending = "";
    });
    this.parser.finish();
    return this.snapshot();
  }
  private consume(work: () => void): void {
    if (this.failed) return;
    try { work(); }
    catch (error) {
      if (!(error instanceof CaptureBudgetError)) throw error;
      this.failed = true;
      this.parser.diagnose(error.message);
    }
  }
}

/** One finished syscall, as a table entry receives it. */
type FinishedCall = { at: number; pid: number | undefined; syscall: string; args: string[]; ret: string };

/**
 * What the capture knows about one syscall. An entry is both the request to strace and the
 * interpretation of its lines, so neither can exist without the other. Every entry reports a coverage
 * loss, applies an observation, or does both.
 */
type SyscallEntry = {
  /**
   * How strace may refuse the name, which would otherwise abort the whole `-e trace=` set:
   * - omitted: every supported strace knows it, on every architecture.
   * - `probe`: newer than some supported strace releases. The running kernel may still have it, so the
   *   tracer probes the installed strace and reports a refused name as a capture loss.
   * - `if-known`: exists only on some architectures, and is older than every supported strace. A
   *   strace that does not know it runs where no traced program can call it, so there is no loss.
   */
  availability?: "probe" | "if-known";
} & (
  | { loss: string; lossWhen?: (args: string[]) => boolean; apply?: ApplyCall }
  | { loss?: undefined; apply: ApplyCall; appliesOnFailure?: true }
);
type ApplyCall = (parser: StraceParser, call: FinishedCall) => void;

/** Why a successful call lowers coverage: it may have changed something the journal cannot see. */
const LOSS = {
  mapping: "memory-mapped file changes are not visible to the journal",
  kernelCopy: "kernel-side copy changes are not visible to the journal",
  ownership: "ownership changes are not represented in a v3 record",
  asyncIo: "asynchronous I/O effects cannot be reconstructed from syscall arguments",
  privilege: "a privilege transition may change tracing coverage",
  namespace: "a filesystem namespace or mount transition makes path attribution uncertain",
  xattr: "extended-attribute changes are not represented in a v3 record",
  specialFile: "special-file creation is not represented in a v3 record",
  hardLink: "hard links are not represented in a v3 record",
  timestamp: "timestamp changes are not represented in a v3 record",
  other: "syscall is not represented in the journal",
} as const;

type Descriptor = { kind: "named" | "path-only" | "unnamed"; path?: AbsolutePath; closeOnExec: boolean };
type ProcessState = { fds: Map<number, Descriptor>; cwd: { path?: AbsolutePath; unknownNamespace?: boolean } };

type Pending = { at: number; pid?: number; syscall: string; args: string };

class StraceParser {
  /**
   * Every syscall the capture knows. {@link straceTraceSet} requests exactly these names and
   * `handleCall` interprets exactly these names; add or remove a syscall here and nowhere else.
   *
   * Only genuine syscall names belong here. A libc wrapper such as `mkfifo` is not one: FIFO creation
   * arrives as `mknod` or `mknodat`. `linux.smoke.test.ts` runs the set through a real strace.
   */
  static readonly syscalls: Readonly<Record<string, SyscallEntry>> = {
    // Process state: working directory, descriptor table, inheritance.
    chdir: { apply: (p, { pid, args }) => p.setCwd(pid, p.resolvePath(args[0], pid, true)) },
    fchdir: { apply: (p, { pid, args }) => p.changeDirectoryTo(pid, args[0]) },
    fork: { apply: (p, call) => p.inheritProcess(call) },
    vfork: { apply: (p, call) => p.inheritProcess(call) },
    clone: { apply: (p, call) => p.inheritProcess(call) },
    clone3: { apply: (p, call) => p.inheritProcess(call) },
    execve: { apply: (p, { pid }) => p.execProcess(pid) },
    execveat: { apply: (p, { pid }) => p.execProcess(pid) },
    unshare: { apply: (p, { pid, args }) => p.handleUnshare(pid, args[0]) },
    fcntl: { apply: (p, { pid, args, ret }) => p.handleFcntl(pid, args, ret) },
    // Linux releases the descriptor even when close reports an error.
    close: { appliesOnFailure: true, apply: (p, { pid, args }) => p.closeDescriptor(pid, args[0]) },
    close_range: { apply: (p, { pid, args }) => p.handleCloseRange(pid, args) },
    dup: { apply: (p, call) => p.duplicateDescriptor(call) },
    dup2: { apply: (p, call) => p.duplicateDescriptor(call) },
    dup3: { apply: (p, call) => p.duplicateDescriptor(call) },

    // Effects the journal represents.
    open: { apply: (p, call) => p.handleOpen(call) },
    openat: { apply: (p, call) => p.handleOpen(call) },
    openat2: { apply: (p, call) => p.handleOpen(call) },
    creat: { apply: (p, call) => p.handleOpen(call) },
    write: { apply: (p, call) => p.handleWrite(call) },
    pwrite64: { apply: (p, call) => p.handleWrite(call) },
    writev: { apply: (p, call) => p.handleWrite(call) },
    pwritev: { apply: (p, call) => p.handleWrite(call) },
    pwritev2: { apply: (p, call) => p.handleWrite(call) },
    truncate: { apply: (p, { at, pid, args }) => p.emitWrite(at, pid, p.resolvePath(args[0], pid)) },
    ftruncate: { apply: (p, { at, pid, args }) => p.emitWrite(at, pid, p.resolveFd(pid, args[0])) },
    rename: {
      apply: (p, { at, pid, args }) => p.emitRename(at, pid, p.resolvePath(args[0], pid, true), p.resolvePath(args[1], pid, true)),
    },
    renameat: {
      apply: (p, { at, pid, args }) =>
        p.emitRename(at, pid, p.resolvePathAt(args[0], args[1], pid, true), p.resolvePathAt(args[2], args[3], pid, true)),
    },
    renameat2: {
      apply: (p, { at, pid, args }) =>
        p.emitRename(at, pid, p.resolvePathAt(args[0], args[1], pid, true), p.resolvePathAt(args[2], args[3], pid, true), args[4]),
    },
    unlink: { apply: (p, { at, pid, args }) => p.emitUnlink(at, pid, p.resolvePath(args[0], pid)) },
    unlinkat: {
      apply: (p, { at, pid, args }) => {
        const path = p.resolvePathAt(args[0], args[1], pid);
        if ((args[2] ?? "0").includes("AT_REMOVEDIR")) p.emitRmdir(at, pid, path);
        else p.emitUnlink(at, pid, path);
      },
    },
    chmod: { apply: (p, { at, pid, args }) => p.emitChmod(at, pid, p.resolvePath(args[0], pid), args[1]) },
    fchmod: { apply: (p, { at, pid, args }) => p.emitChmod(at, pid, p.resolveFd(pid, args[0]), args[1]) },
    fchmodat: { apply: (p, { at, pid, args }) => p.emitChmod(at, pid, p.resolvePathAt(args[0], args[1], pid), args[2]) },
    // Arrived in strace 6.5 (Linux 6.6); Debian 12 ships strace 6.1 and Ubuntu 22.04 ships 5.16.
    fchmodat2: {
      availability: "probe",
      apply: (p, { at, pid, args }) => p.emitChmod(at, pid, p.resolvePathAt(args[0], args[1], pid), args[2]),
    },
    symlink: { apply: (p, { at, pid, args }) => p.emitSymlink(at, pid, p.resolvePath(args[1], pid), decodeLinkTarget(args[0])) },
    symlinkat: {
      apply: (p, { at, pid, args }) => p.emitSymlink(at, pid, p.resolvePathAt(args[1], args[2], pid), decodeLinkTarget(args[0])),
    },
    mkdir: { apply: (p, { at, pid, args }) => p.emitMkdir(at, pid, p.resolvePath(args[0], pid), args[1]) },
    mkdirat: { apply: (p, { at, pid, args }) => p.emitMkdir(at, pid, p.resolvePathAt(args[0], args[1], pid), args[2]) },
    rmdir: { apply: (p, { at, pid, args }) => p.emitRmdir(at, pid, p.resolvePath(args[0], pid)) },

    // Coverage losses. The shared inode of a hard link stays a gap, but its new name is evidence of a creation.
    link: {
      loss: LOSS.hardLink,
      apply: (p, { at, pid, args }) => p.emitLink(at, pid, p.resolvePath(args[0], pid, true), p.resolvePath(args[1], pid, true)),
    },
    linkat: {
      loss: LOSS.hardLink,
      apply: (p, { at, pid, args }) => {
        if (args[4]?.trim() !== "0") return;
        p.emitLink(at, pid, p.resolvePathAt(args[0], args[1], pid, true), p.resolvePathAt(args[2], args[3], pid, true));
      },
    },
    // A mapping is only a gap when it is shared, writable and file-backed; ordinary anonymous
    // allocations would otherwise mark almost every process as incomplete.
    mmap: { loss: LOSS.mapping, lossWhen: isSharedWritableFileMap },
    mmap2: { availability: "if-known", loss: LOSS.mapping, lossWhen: isSharedWritableFileMap },
    msync: { loss: LOSS.mapping },
    sendfile: { loss: LOSS.kernelCopy },
    sendfile64: { availability: "if-known", loss: LOSS.kernelCopy },
    copy_file_range: { loss: LOSS.kernelCopy },
    splice: { loss: LOSS.kernelCopy },
    io_uring_setup: { loss: LOSS.asyncIo },
    io_uring_enter: { loss: LOSS.asyncIo },
    fallocate: { loss: LOSS.other },
    chown: { loss: LOSS.ownership },
    lchown: { loss: LOSS.ownership },
    fchown: { loss: LOSS.ownership },
    fchownat: { loss: LOSS.ownership },
    setxattr: { loss: LOSS.xattr },
    lsetxattr: { loss: LOSS.xattr },
    fsetxattr: { loss: LOSS.xattr },
    removexattr: { loss: LOSS.xattr },
    lremovexattr: { loss: LOSS.xattr },
    fremovexattr: { loss: LOSS.xattr },
    // 64-bit Arm has only utimensat; x86-64 also has the three older calls.
    utimensat: { loss: LOSS.timestamp },
    utimensat_time64: { availability: "if-known", loss: LOSS.timestamp },
    utime: { availability: "if-known", loss: LOSS.timestamp },
    utimes: { availability: "if-known", loss: LOSS.timestamp },
    futimesat: { availability: "if-known", loss: LOSS.timestamp },
    mknod: { loss: LOSS.specialFile },
    mknodat: { loss: LOSS.specialFile },
    setuid: { loss: LOSS.privilege },
    setgid: { loss: LOSS.privilege },
    setreuid: { loss: LOSS.privilege },
    setregid: { loss: LOSS.privilege },
    setresuid: { loss: LOSS.privilege },
    setresgid: { loss: LOSS.privilege },
    setfsuid: { loss: LOSS.privilege },
    setfsgid: { loss: LOSS.privilege },
    setgroups: { loss: LOSS.privilege },
    setns: { loss: LOSS.namespace, apply: (p, { pid }) => { p.processState(pid).cwd = { unknownNamespace: true }; } },
    chroot: { loss: LOSS.namespace, apply: (p, { pid }) => { p.processState(pid).cwd.unknownNamespace = true; } },
    pivot_root: { loss: LOSS.namespace, apply: (p, { pid }) => { p.processState(pid).cwd.unknownNamespace = true; } },
    mount: { loss: LOSS.namespace },
    umount2: { loss: LOSS.namespace },
  };

  private readonly options: ParseStraceOptions;
  private readonly records: TracerRecord[] = [];
  private readonly unsupported = new Set<string>();
  private readonly diagnostics: string[] = [];
  private readonly pending = new Map<string, Pending>();
  /** Open file descriptors per pid, so a `write` can be tied back to a path. */
  private readonly processes = new Map<string, ProcessState>();
  private rootKey?: string;
  private seededRoot = false;
  rootExited = false;
  private readonly seenUnsupported = new Set<string>();

  constructor(options: ParseStraceOptions) {
    this.options = options;
    this.rootKey = options.rootPid === undefined ? undefined : pidKey(options.rootPid);
  }

  feed(rawLine: string): void {
    // Raw lines are transient and already bounded by auditBytes; metadata is charged only for
    // what the parser retains (records, descriptor state, unfinished calls).
    this.options.budget?.consume("auditLines", 1);
    const line = rawLine.replace(/\r$/, "").trimEnd();
    if (line.length === 0) return;

    const prefix = stripPrefix(line);
    if (prefix.rest.length === 0) return;
    if (/^\+\+\+ (?:exited|killed)/.test(prefix.rest)) {
      if (pidKey(prefix.pid) === this.rootKey) this.rootExited = true;
      this.processes.delete(pidKey(prefix.pid));
      this.pending.delete(pidKey(prefix.pid));
      return;
    }
    if (prefix.rest.includes("superseded by execve")) {
      this.processes.clear();
      this.diagnose("exec changed thread identity; inherited process state is unknown");
      return;
    }

    const resumed = /^<\.\.\.\s+(\w+)\s+resumed>(.*)$/.exec(prefix.rest);
    if (resumed) {
      const key = pidKey(prefix.pid);
      const pending = this.pending.get(key);
      const syscall = resumed[1] ?? "";
      const tail = resumed[2] ?? "";
      if (!pending || pending.syscall !== syscall) {
        if (syscall === "execve" || syscall === "execveat") this.processes.delete(key);
        this.diagnose(`resumed syscall without a matching unfinished line: ${syscall}`);
        return;
      }
      this.pending.delete(key);
      const { args, ret } = resumeArgs(pending.args, tail);
      this.handleCall(pending.at, prefix.pid ?? pending.pid, syscall, args, ret);
      return;
    }

    const call = splitCall(prefix.rest);
    if (!call) return;

    if (call.unfinished) {
      this.options.budget?.consume("metadataBytes", Buffer.byteLength(call.args) + 256);
      this.pending.set(pidKey(prefix.pid), {
        at: prefix.at,
        pid: prefix.pid,
        syscall: call.syscall,
        args: call.args,
      });
      return;
    }

    this.handleCall(prefix.at, prefix.pid, call.syscall, call.args, call.ret);
  }

  /** Flushes dangling unfinished syscalls as coverage gaps. */
  finish(): void {
    for (const pending of this.pending.values()) {
      this.diagnose(`unfinished syscall was never resumed: ${pending.syscall}`);
    }
    this.pending.clear();
  }

  result(): TracerResult {
    return {
      records: this.records.slice(),
      ...(this.options.excludedRoots ? { excludedRoots: this.options.excludedRoots } : {}),
      unsupported: [...this.unsupported].sort(),
      diagnostics: this.diagnostics.slice(),
    };
  }

  diagnose(reason: string): void {
    const bounded = reason.slice(0, 1024);
    if (this.diagnostics.length < 32 && !this.diagnostics.includes(bounded)) this.diagnostics.push(bounded);
  }

  private emit(record: TracerRecord): void {
    // Two-endpoint records are filtered per endpoint during reconstruction.
    const paths = "path" in record && record.path ? [record.path] : [];
    if (paths.some(path => this.options.excludedRoots?.some(root => path === root || path.startsWith(root + "/")))) return;
    this.options.budget?.consume("metadataBytes", Buffer.byteLength(JSON.stringify(record)) + 128);
    this.records.push(record);
  }

  private handleCall(at: number, pid: number | undefined, syscall: string, argsBody: string, ret: string): void {
    const args = splitArgs(argsBody);
    const failed = ret.startsWith("-");
    this.processState(pid);
    if (!Object.hasOwn(StraceParser.syscalls, syscall)) return;
    const entry = StraceParser.syscalls[syscall]!;
    if (entry.loss !== undefined) {
      if (failed || entry.lossWhen?.(args) === false) return;
      this.markUnsupported(syscall, undefined);
      this.emit({ op: "unsupported", at, pid, syscall, reason: entry.loss });
    } else if (failed && !entry.appliesOnFailure) return;
    entry.apply?.(this, { at, pid, syscall, args, ret });
  }

  private changeDirectoryTo(pid: number | undefined, rawFd: string | undefined): void {
    const descriptor = this.descriptor(pid, rawFd);
    this.setCwd(pid, descriptor?.kind === "unnamed" ? undefined : descriptor?.path);
    if (!this.processState(pid).cwd.path) this.diagnose("fchdir target is unknown");
  }

  private execProcess(pid: number | undefined): void {
    const state = this.processState(pid);
    this.options.budget?.consume("metadataBytes", state.fds.size * 96 + 256);
    state.fds = new Map([...state.fds].filter(([, descriptor]) => !descriptor.closeOnExec));
  }

  private closeDescriptor(pid: number | undefined, rawFd: string | undefined): void {
    const fd = fdNumber(rawFd);
    if (fd !== undefined) this.fdMap(pid).delete(fd);
  }

  private duplicateDescriptor({ pid, syscall, args, ret }: FinishedCall): void {
    const to = fdNumber(ret);
    if (to === undefined) return;
    const source = this.descriptor(pid, args[0]);
    if (syscall === "dup2" && fdNumber(args[0]) === to) return;
    this.fdMap(pid).delete(to);
    if (source) this.fdMap(pid).set(to, { ...source, closeOnExec: syscall === "dup3" && /O_CLOEXEC|0x80000|524288/.test(args[2] ?? "") });
  }

  private handleOpen({ at, pid, syscall, args, ret }: FinishedCall): void {
    let path: AbsolutePath | undefined;
    let flags: string;
    if (syscall === "creat") {
      path = this.resolvePath(args[0], pid);
      flags = "O_CREAT|O_WRONLY|O_TRUNC";
    } else if (syscall === "open") {
      path = this.resolvePath(args[0], pid);
      flags = args[1] ?? "";
    } else {
      path = this.resolvePathAt(args[0], args[1], pid);
      flags = args[2] ?? "";
    }
    const fd = fdFromReturn(ret);
    if (fd !== undefined) this.fdMap(pid).delete(fd);

    let mode = parseMode(args[args.length - 1]);
    let constrained = false;
    if (this.processState(pid).cwd.unknownNamespace) return;
    if (syscall === "openat2") {
      const how = openHow(args[2]);
      mode = parseMode(how?.mode);
      flags = how?.flags ?? "";
      constrained = !how || !/^(?:0+|0x0+)$/.test(how.resolve);
      if (constrained) {
        this.diagnose("openat2 resolution or structure is not fully decoded; only an annotated result can be observed without creation proof");
        const actual = fdAnnotation(ret);
        path = actual === undefined ? undefined : normalizeRoot(actual, this.options);
      }
    }
    const decoded = openFlags(flags);
    if (decoded.kind === "unnamed") {
      if (fd !== undefined) this.fdMap(pid).set(fd, { kind: "unnamed", closeOnExec: decoded.closeOnExec });
      if (path !== undefined) this.diagnose("unnamed temporary descriptor observed; no named-path effect is inferred");
      return;
    }
    if (fd !== undefined && (path !== undefined || decoded.kind === "path-only"))
      this.fdMap(pid).set(fd, { kind: decoded.kind, path, closeOnExec: decoded.closeOnExec });
    if (path === undefined) return;
    if (!decoded.known) this.diagnose("open flags could not be fully decoded; creation and truncation remain unknown");
    this.emit({
      op: "open",
      at,
      pid,
      path,
      created: decoded.created,
      ...(decoded.created && decoded.exclusive && !constrained ? { exclusive: true } : {}),
      truncated: decoded.truncated,
      mode,
    });
  }

  private handleWrite({ at, pid, args, ret }: FinishedCall): void {
    if (Number.parseInt(ret) > 0) this.emitWrite(at, pid, this.resolveFd(pid, args[0]));
  }

  /**
   * A run of content changes to one path by one process, with no other record in between, is one
   * write: reconstruction samples the file once per record at close, so repeated records would only
   * repeat the same event. Coalescing keeps a streamed download (thousands of chunked writes) from
   * exhausting the capture budget while the first write keeps its time and attribution.
   */
  private emitWrite(at: number, pid: number | undefined, path: AbsolutePath | undefined): void {
    if (path === undefined) return;
    const last = this.records.at(-1);
    if (last?.op === "write" && last.path === path && last.pid === pid) return;
    this.emit({ op: "write", at, pid, path });
  }

  private emitRename(at: number, pid: number | undefined, from: AbsolutePath | undefined, to: AbsolutePath | undefined, flags = "0"): void {
    if (from === undefined || to === undefined) return;
    if (!normalizeRoot(from, this.options) && !normalizeRoot(to, this.options)) return;
    const flag = flags.trim();
    const numeric = /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(flag) ? Number(flag) : undefined;
    const semantics = flag === "RENAME_EXCHANGE" || numeric === 2 ? "exchange" :
      flag === "RENAME_NOREPLACE" || numeric === 1 || numeric === 0 ? undefined : "uncertain";
    this.emit({ op: "rename", at, pid, from, to, ...(semantics ? { semantics } : {}),
      ...(flag === "RENAME_NOREPLACE" || numeric === 1 ? { noReplace: true } : {}) });
  }

  private emitLink(at: number, pid: number | undefined, from: AbsolutePath | undefined, to: AbsolutePath | undefined): void {
    if (from === undefined || to === undefined || !normalizeRoot(to, this.options)) return;
    this.emit({ op: "link", at, pid, from, to });
  }

  private emitUnlink(at: number, pid: number | undefined, path: AbsolutePath | undefined): void {
    if (path === undefined) return;
    this.emit({ op: "unlink", at, pid, path });
  }

  private emitRmdir(at: number, pid: number | undefined, path: AbsolutePath | undefined): void {
    if (path === undefined) return;
    this.emit({ op: "rmdir", at, pid, path });
  }

  private emitChmod(at: number, pid: number | undefined, path: AbsolutePath | undefined, rawMode: string | undefined): void {
    if (path === undefined) return;
    const mode = parseMode(rawMode);
    if (mode === undefined) return;
    this.emit({ op: "chmod", at, pid, path, mode });
  }

  private emitSymlink(
    at: number,
    pid: number | undefined,
    path: AbsolutePath | undefined,
    target: AbsolutePath | undefined,
  ): void {
    if (path === undefined || target === undefined) return;
    this.emit({ op: "symlink", at, pid, path, target });
  }

  private emitMkdir(at: number, pid: number | undefined, path: AbsolutePath | undefined, rawMode: string | undefined): void {
    if (path === undefined) return;
    this.emit({ op: "mkdir", at, pid, path, mode: parseMode(rawMode) });
  }

  private markUnsupported(syscall: string, path: AbsolutePath | undefined): void {
    const key = path === undefined ? syscall : `${syscall}:${path}`;
    if (this.seenUnsupported.has(key)) return;
    this.seenUnsupported.add(key);
    this.unsupported.add(syscall);
  }

  private processState(pid: number | undefined): ProcessState {
    const key = pidKey(pid);
    let state = this.processes.get(key);
    if (!state) {
      this.rootKey ??= key;
      const initial = key === this.rootKey && !this.seededRoot;
      if (initial) this.seededRoot = true;
      state = { fds: new Map(), cwd: { path: initial ? this.options.cwd : undefined } };
      this.processes.set(key, state);
    }
    return state;
  }

  private setCwd(pid: number | undefined, path: string | undefined): void {
    if (path !== undefined) this.options.budget?.consume("metadataBytes", Buffer.byteLength(path));
    this.processState(pid).cwd.path = path;
  }

  private fdMap(pid: number | undefined): Map<number, Descriptor> { return this.processState(pid).fds; }

  private descriptor(pid: number | undefined, raw: string | undefined): Descriptor | undefined {
    const fd = fdNumber(raw);
    const known = fd === undefined ? undefined : this.fdMap(pid).get(fd);
    if (known && known.kind !== "named") return known;
    const annotation = fdAnnotation(raw);
    if (raw !== undefined && /^\d+<[^>]*>\(deleted\)/.test(raw.trim())) {
      this.diagnose("deleted descriptor has no verified live pathname; named-path effect is unknown");
      return undefined;
    }
    if (annotation !== undefined) {
      const path = normalizeRoot(annotation, this.options);
      return path === undefined ? undefined : { kind: "named", path, closeOnExec: known?.closeOnExec ?? false };
    }
    return known;
  }

  private resolveFd(pid: number | undefined, raw: string | undefined): AbsolutePath | undefined {
    if (this.processState(pid).cwd.unknownNamespace) return undefined;
    const descriptor = this.descriptor(pid, raw);
    return descriptor?.kind === "named" ? descriptor.path : undefined;
  }

  private inheritProcess({ pid, syscall, args, ret }: FinishedCall): void {
    const child = fdNumber(ret);
    if (child === undefined || child <= 0) return;
    const key = pidKey(child);
    if (this.processes.has(key)) {
      this.diagnose("child observed before fork completion; inherited state remains unknown");
      return;
    }
    const parent = this.processState(pid);
    let flags = "0";
    if (syscall === "clone") flags = args.find(arg => arg.startsWith("flags="))?.slice(6) ?? "unknown";
    if (syscall === "clone3") flags = args[0]?.startsWith("{") && args[0].endsWith("}") ?
      splitArgs(args[0].slice(1, -1)).find(arg => arg.startsWith("flags="))?.slice(6) ?? "unknown" : "unknown";
    const sharing = cloneSharing(flags);
    if (!sharing) {
      this.processes.set(key, { fds: new Map(), cwd: {} });
      this.diagnose("process clone flags were not decoded; inherited state is unknown");
      return;
    }
    this.options.budget?.consume("metadataBytes", sharing.files ? 256 : parent.fds.size * 64 + 256);
    this.processes.set(key, {
      fds: sharing.files ? parent.fds : new Map(parent.fds),
      cwd: sharing.namespace ? { unknownNamespace: true } : sharing.fs ? parent.cwd : { ...parent.cwd },
    });
    if (this.processes.get(key)?.cwd.unknownNamespace) this.diagnose("child filesystem namespace is unknown");
    if (sharing.untraced) this.diagnose("clone requested an untraced child; descendant coverage is unknown");
  }

  private handleUnshare(pid: number | undefined, raw: string | undefined): void {
    const state = this.processState(pid);
    const flags = raw?.split("|").map((flag) => flag.trim()) ?? [];
    if (!flags.length || flags.some((flag) => flag !== "CLONE_FILES" && flag !== "CLONE_FS" && flag !== "0")) {
      state.cwd = { unknownNamespace: true };
      this.diagnose("unshare changed unverified process state");
      return;
    }
    if (flags.includes("CLONE_FILES")) {
      this.options.budget?.consume("metadataBytes", state.fds.size * 96);
      state.fds = new Map(state.fds);
    }
    if (flags.includes("CLONE_FS")) state.cwd = { ...state.cwd };
  }

  private handleCloseRange(pid: number | undefined, args: string[]): void {
    const state = this.processState(pid);
    const bound = (raw: string | undefined) => {
      if (raw === "~0U" || raw === "~0") return 0xffffffff;
      if (!raw || !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(raw)) return undefined;
      const value = Number(raw);
      return value <= 0xffffffff ? value : undefined;
    };
    const first = bound(args[0]);
    const last = bound(args[1]);
    const flags = args[2]?.split("|").map((flag) => flag.trim()) ?? [];
    const modes: Record<string, number> = {
      "0": 0, "2": 2, "4": 4, "6": 6, "0x0": 0, "0x2": 2, "0x4": 4, "0x6": 6,
      CLOSE_RANGE_UNSHARE: 2, CLOSE_RANGE_CLOEXEC: 4,
    };
    if (first === undefined || last === undefined || first > last || !flags.length || flags.some((flag) => !Object.hasOwn(modes, flag))) {
      state.fds.clear();
      this.diagnose("close_range bounds or flags could not be decoded; descriptor state is unknown");
      return;
    }
    const mode = flags.reduce((bits, flag) => bits | modes[flag]!, 0);
    if (mode & 2) {
      this.options.budget?.consume("metadataBytes", state.fds.size * 96);
      state.fds = new Map(state.fds);
    }
    for (const [fd, descriptor] of state.fds) {
      if (fd < first || fd > last) continue;
      if (mode & 4) state.fds.set(fd, { ...descriptor, closeOnExec: true });
      else state.fds.delete(fd);
    }
  }

  private handleFcntl(pid: number | undefined, args: string[], ret: string): void {
    const command = args[1];
    if (command === "F_DUPFD" || command === "F_DUPFD_CLOEXEC") {
      const to = fdNumber(ret), source = this.descriptor(pid, args[0]);
      if (to !== undefined) {
        this.fdMap(pid).delete(to);
        if (source) this.fdMap(pid).set(to, { ...source, closeOnExec: command === "F_DUPFD_CLOEXEC" });
      }
    } else if (command === "F_SETFD") {
      const fd = fdNumber(args[0]), source = this.descriptor(pid, args[0]);
      if (fd === undefined) return;
      if (args[2] === "FD_CLOEXEC" || args[2] === "1" || args[2] === "0x1" || args[2] === "0") {
        if (source) this.fdMap(pid).set(fd, { ...source, closeOnExec: args[2] !== "0" });
      } else { this.fdMap(pid).delete(fd); this.diagnose("descriptor close-on-exec flags are unknown"); }
    }
  }

  private resolvePath(raw: string | undefined, pid?: number, unscoped = false): AbsolutePath | undefined {
    if (raw === undefined || this.processState(pid).cwd.unknownNamespace) return undefined;
    const value = decodeStraceString(raw);
    if (value === undefined) return undefined;
    return this.absolute(value, undefined, pid, unscoped);
  }

  /** Resolves `(dirfd, path)` pairs, honoring an annotated dirfd and `AT_FDCWD`. */
  private resolvePathAt(dirfd: string | undefined, raw: string | undefined, pid: number | undefined, unscoped = false): AbsolutePath | undefined {
    if (raw === undefined || this.processState(pid).cwd.unknownNamespace) return undefined;
    const value = decodeStraceString(raw);
    if (value === undefined) return undefined;
    return this.absolute(value, dirfd, pid, unscoped);
  }

  private absolute(value: AbsolutePath, dirfd: string | undefined, pid?: number, unscoped = false): AbsolutePath | undefined {
    const options = unscoped ? {} : this.options;
    if (value.startsWith("/")) return normalizeRoot(value, options);
    const base = this.baseDir(dirfd, pid);
    if (base === undefined) {
      this.diagnose(`relative path with no known directory: ${value}`);
      return undefined;
    }
    return normalizeRoot(joinPath(base, value), options);
  }

  /**
   * The directory a relative path is resolved against, in order of evidence: the `-y` annotation
   * strace printed for the fd (`5</dir>`, `AT_FDCWD</dir>` — the tracee's working directory at the
   * moment of the syscall), the fd map for a bare descriptor whose `open` was recorded, and finally
   * the observed cwd for AT_FDCWD only. Unknown numeric descriptors never imply cwd.
   * The annotation is returned untested so the caller root-filters the
   * joined path: a directory outside the observe roots then drops the record as out of scope instead
   * of silently resolving it against `cwd`.
   */
  private baseDir(dirfd: string | undefined, pid: number | undefined): AbsolutePath | undefined {
    if (dirfd === undefined || dirfd === "AT_FDCWD") return this.processState(pid).cwd.path;
    const annotated = fdAnnotation(dirfd);
    if (annotated !== undefined && annotated.length > 0) {
      if (dirfd.startsWith("AT_FDCWD")) this.setCwd(pid, annotated);
      return annotated;
    }
    const fd = fdNumber(dirfd);
    if (fd !== undefined) {
      return this.fdMap(pid).get(fd)?.path;
    }
    return undefined;
  }
}

// --- trace request -------------------------------------------------------------------------------

/**
 * The `-e trace=` value that requests every syscall the parser interprets, without `omitted` names.
 * strace skips an unknown name written `?name` instead of rejecting the set.
 */
export function straceTraceSet(omitted: readonly string[] = []): string {
  return Object.entries(StraceParser.syscalls)
    .filter(([name]) => !omitted.includes(name))
    .map(([name, entry]) => (entry.availability === "if-known" ? `?${name}` : name))
    .join(",");
}

/** Names an installed strace may be too old to know; omitting one is a capture loss. */
export const PROBED_SYSCALLS: readonly string[] = Object.entries(StraceParser.syscalls)
  .filter(([, entry]) => entry.availability === "probe")
  .map(([name]) => name);

// --- line parsing helpers -----------------------------------------------------------------------

type Prefix = { at: number; pid?: number; rest: string };

/** Strips the `[pid N]` or `pid timestamp` prefix strace writes with `-f`/`-ttt`. */
function stripPrefix(line: string): Prefix {
  const bracket = /^\[pid\s+(\d+)\]\s*(.*)$/.exec(line);
  if (bracket) return { at: 0, pid: Number(bracket[1]), rest: bracket[2] ?? "" };

  const tokens = line.split(/\s+/);
  const first = tokens[0] ?? "";
  const second = tokens[1] ?? "";
  if (/^\d+$/.test(first) && /^\d+\.\d+$/.test(second)) {
    return { at: Number(second) * 1000, pid: Number(first), rest: tokens.slice(2).join(" ") };
  }
  if (/^\d+\.\d+$/.test(first)) {
    return { at: Number(first) * 1000, rest: tokens.slice(1).join(" ") };
  }
  return { at: 0, rest: line };
}

type Call = { syscall: string; args: string; ret: string; unfinished: boolean };

/** Splits `syscall(args) = ret`, tolerating `)` inside quoted strings and `<unfinished ...>`. */
function splitCall(rest: string): Call | undefined {
  const open = rest.indexOf("(");
  if (open <= 0) return undefined;
  const syscall = rest.slice(0, open).trim();
  if (!/^[A-Za-z_]\w*$/.test(syscall)) return undefined;

  const body = scanArgs(rest, open + 1);
  if (body.unfinished) return { syscall, args: body.args, ret: "", unfinished: true };
  if (body.endIndex < 0) return undefined;

  const tail = rest.slice(body.endIndex);
  const eq = tail.indexOf("=");
  const ret = eq >= 0 ? tail.slice(eq + 1).trim() : "";
  return { syscall, args: body.args, ret, unfinished: false };
}

/** Scans from just after `(` to the matching `)`, honoring strace string quoting. */
function scanArgs(rest: string, start: number): { args: string; endIndex: number; unfinished: boolean } {
  let inString = false;
  let inAnnotation = false;
  let escaped = false;
  let depth = 0;
  for (let i = start; i < rest.length; i += 1) {
    const ch = rest[i]!;
    if (inAnnotation) {
      if (ch === ">") inAnnotation = false;
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "<" && rest.startsWith("<unfinished", i)) {
      return { args: rest.slice(start, i).replace(/,\s*$/, ""), endIndex: -1, unfinished: true };
    }
    if (ch === "<") { inAnnotation = true; continue; }
    if (ch === "(") depth++;
    if (ch === ")") {
      if (depth > 0) depth--;
      else return { args: rest.slice(start, i), endIndex: i + 1, unfinished: false };
    }
  }
  return { args: rest.slice(start), endIndex: -1, unfinished: false };
}

/** Splits a syscall argument list on top-level commas (never inside quotes). */
export function splitArgs(body: string): string[] {
  const args: string[] = [];
  let current = "";
  let inString = false;
  let inAnnotation = false;
  let escaped = false;
  let depth = 0;
  for (const ch of body) {
    if (inAnnotation) {
      current += ch;
      if (ch === ">") inAnnotation = false;
      continue;
    }
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      current += ch;
      continue;
    }
    if (ch === "<") { inAnnotation = true; current += ch; continue; }
    if ("{[(".includes(ch)) depth++;
    else if ("}])".includes(ch)) depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      args.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0 || args.length > 0) args.push(current.trim());
  return args;
}

/** Decodes one strace string literal (`"..."`), or returns non-string arguments unchanged. */
export function decodeStraceString(raw: string): string | undefined {
  const value = raw.trim();
  if (!value.startsWith('"')) return value.length > 0 ? value : undefined;
  if (!value.endsWith('"') || value.length < 2) return undefined;
  const body = value.slice(1, -1);
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) break;
    i += 1;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "t":
        out += "\t";
        break;
      case "r":
        out += "\r";
        break;
      case "\\":
        out += "\\";
        break;
      case '"':
        out += '"';
        break;
      case "0":
      case "1":
      case "2":
      case "3":
      case "4":
      case "5":
      case "6":
      case "7": {
        const oct = body.slice(i, i + 3);
        out += String.fromCharCode(parseInt(oct, 8) || 0);
        i += 2;
        break;
      }
      case "x": {
        const hex = body.slice(i + 1, i + 3);
        out += String.fromCharCode(parseInt(hex, 16) || 0);
        i += 2;
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
}

/** Recombines an `<unfinished ...>` argument prefix with its `<... name resumed>` tail. */
function resumeArgs(prefix: string, tail: string): { args: string; ret: string } {
  const close = tail.lastIndexOf(")");
  if (close < 0) return { args: `${prefix}${tail}`, ret: "" };
  const args = `${prefix}${tail.slice(0, close)}`;
  const ret = tail
    .slice(close + 1)
    .replace(/^[^=]*=\s*/, "")
    .trim();
  return { args, ret };
}

/** Reads an fd number out of `3`, `3</path>`, or a return value like `3</path>`. */
function fdNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const match = /^(\d+)/.exec(raw.trim());
  return match ? Number(match[1]) : undefined;
}

/** The path strace's `-y` annotation attached to a dirfd or `AT_FDCWD` (`5</dir>`, `AT_FDCWD</dir>`). */
function fdAnnotation(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const match = /^(?:\d+|AT_FDCWD)<([^>]*)>/.exec(raw.trim());
  return match ? (match[1] ?? "") : undefined;
}

/**
 * A symlink target, kept exactly as the tracee wrote it. The kernel stores the string
 * uninterpreted — it may be relative to the link's own directory, dangle, or point outside the
 * observe roots — and uninstall later verifies the record against `readlink`, so resolving or
 * root-filtering it would corrupt or drop the entry.
 */
function decodeLinkTarget(raw: string | undefined): AbsolutePath | undefined {
  if (raw === undefined) return undefined;
  return decodeStraceString(raw);
}

function fdFromReturn(ret: string): number | undefined {
  const match = /^(\d+)/.exec(ret.trim());
  return match ? Number(match[1]) : undefined;
}

function isSharedWritableFileMap(args: string[]): boolean {
  const prot = args[2] ?? "";
  const flags = args[3] ?? "";
  const fd = args[4] ?? "";
  if (!prot.includes("PROT_WRITE")) return false;
  if (!flags.includes("MAP_SHARED")) return false;
  if (flags.includes("MAP_ANONYMOUS") || flags.includes("MAP_ANON")) return false;
  return /^\d+<[^>]*>/.test(fd);
}

/** Decode complete open_how fields; abbreviated/unreadable/future structures stay unknown. */
function openHow(raw: string | undefined): { flags: string; mode?: string; resolve: string } | undefined {
  if (!raw?.startsWith("{") || !raw.endsWith("}")) return;
  const fields = new Map<string, string>();
  for (const field of splitArgs(raw.slice(1, -1))) {
    const match = /^(flags|mode|resolve)=(.+)$/.exec(field);
    if (!match || fields.has(match[1]!)) return;
    fields.set(match[1]!, match[2]!);
  }
  const flags = fields.get("flags"), resolve = fields.get("resolve");
  return flags !== undefined && resolve !== undefined ? { flags, resolve, mode: fields.get("mode") } : undefined;
}

/** Creation bits are shared by supported Linux targets; O_PATH and unnamed tmpfiles name no new object. */
function openFlags(raw: string): { known: boolean; created: boolean; exclusive: boolean; truncated: boolean; kind: Descriptor["kind"]; closeOnExec: boolean } {
  const named: Record<string, bigint> = { O_CREAT: 0x40n, O_EXCL: 0x80n, O_TRUNC: 0x200n, O_PATH: 0x200000n, O_TMPFILE: 0x400000n, O_CLOEXEC: 0x80000n };
  const ordinary = new Set(["O_RDONLY", "O_WRONLY", "O_RDWR", "O_APPEND", "O_ASYNC", "FASYNC", "O_DIRECT", "O_DIRECTORY", "O_DSYNC", "O_LARGEFILE", "O_NOATIME", "O_NOCTTY", "O_NOFOLLOW", "O_NONBLOCK", "O_NDELAY", "O_SYNC", "O_RSYNC", "O_ACCMODE"]);
  let bits = 0n, known = raw.length > 0;
  for (const part of raw.split("|").map(value => value.trim())) {
    if (Object.hasOwn(named, part)) bits |= named[part]!;
    else if (/^(?:0x[0-9a-f]+|0[0-7]+|[1-9][0-9]*|0)$/i.test(part)) {
      const numeric = BigInt(/^0[0-7]+$/.test(part) ? `0o${part.slice(1)}` : part);
      if ((numeric & ~0x7fffffn) !== 0n) known = false;
      bits |= numeric;
    } else if (!ordinary.has(part)) known = false;
  }
  const naming = known && (bits & (0x200000n | 0x400000n)) === 0n;
  return { known, kind: (bits & 0x400000n) !== 0n ? "unnamed" : (bits & 0x200000n) !== 0n ? "path-only" : "named",
    closeOnExec: (bits & 0x80000n) !== 0n, created: naming && (bits & 0x40n) !== 0n, exclusive: naming && (bits & 0x80n) !== 0n,
    truncated: naming && (bits & 0x200n) !== 0n };
}

function cloneSharing(raw: string): { files: boolean; fs: boolean; namespace: boolean; untraced: boolean } | undefined {
  const supported = new Set(["CLONE_VM", "CLONE_FS", "CLONE_FILES", "CLONE_SIGHAND", "CLONE_PIDFD", "CLONE_PTRACE", "CLONE_VFORK", "CLONE_PARENT", "CLONE_THREAD", "CLONE_NEWNS", "CLONE_SYSVSEM", "CLONE_SETTLS", "CLONE_PARENT_SETTID", "CLONE_CHILD_CLEARTID", "CLONE_DETACHED", "CLONE_UNTRACED", "CLONE_CHILD_SETTID", "CLONE_NEWCGROUP", "CLONE_NEWUTS", "CLONE_NEWIPC", "CLONE_NEWUSER", "CLONE_NEWPID", "CLONE_NEWNET", "CLONE_IO", "CLONE_CLEAR_SIGHAND", "CLONE_INTO_CGROUP", "CLONE_NEWTIME", "SIGCHLD"]);
  let files = false, fs = false, namespace = false, untraced = false;
  for (const flag of raw.split("|").map(value => value.trim())) {
    if (/^(?:0x[0-9a-f]+|0[0-7]+|[1-9][0-9]*|0)$/i.test(flag)) {
      const bits = BigInt(/^0[0-7]+$/.test(flag) ? `0o${flag.slice(1)}` : flag);
      if (bits > 0x3ffffffffn) return;
      files ||= (bits & 0x400n) !== 0n; fs ||= (bits & 0x200n) !== 0n;
      namespace ||= (bits & 0x10020000n) !== 0n;
      untraced ||= (bits & 0x00800000n) !== 0n;
    } else {
      if (!supported.has(flag)) return;
      files ||= flag === "CLONE_FILES"; fs ||= flag === "CLONE_FS";
      namespace ||= flag === "CLONE_NEWNS" || flag === "CLONE_NEWUSER";
      untraced ||= flag === "CLONE_UNTRACED";
    }
  }
  return { files, fs, namespace, untraced };
}

function parseMode(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!/^0[0-7]{1,4}$/.test(value)) return undefined;
  return parseInt(value, 8);
}

function pidKey(pid: number | undefined): string {
  return pid === undefined ? "?" : String(pid);
}

/**
 * Applies the observe-root filter to a traced path and keeps the path as traced. The filter decides
 * on the lexically normalized form (`..` at the root stays at the root); the traced spelling is
 * preserved because `reconstruct.ts` resolves symlinked components against the real filesystem
 * before the path is recorded, and that resolution needs the original segments.
 */
function normalizeRoot(path: string, options: ParseStraceOptions): AbsolutePath | undefined {
  const normalized = normalizeAbsolutePath(path);
  if (normalized === undefined) return undefined;
  const roots = options.roots;
  if (roots === undefined || roots.length === 0) return path;
  return inRoots(normalized, roots) ? path : undefined;
}

function joinPath(base: string, relative: string): AbsolutePath {
  const left = base.endsWith("/") ? base.slice(0, -1) : base;
  const right = relative.startsWith("/") ? relative.slice(1) : relative;
  return `${left}/${right}`;
}
