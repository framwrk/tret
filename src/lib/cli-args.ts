// The command line: argv in, one typed request (or usage error) out.
//
// Everything Tret knows about its commands and flags is in the two tables below. Parsing and the help
// text both read them, so a flag cannot be accepted by a command without its help saying so.

import { DEFAULT_BACKUP_POLICY, DEFAULT_BACKUP_SIZE_LIMIT_BYTES } from "./store";
import type { BackupPolicy } from "./capture/normalize";
import type { CaptureSettings } from "../types";
import { SCRIPT_NAME } from "../constants";
import { resolve } from "node:path";

/** What one run was asked to do. A missing selector stays `undefined`; the command reports it. */
export type CommandRequest =
  | { command: "help" }
  | { command: "version" }
  | {
      command: "install";
      /**
       * The URL or pasted `curl ... | bash` line, as one string. Empty means nothing was supplied and
       * install may ask for a paste.
       */
      url: string;
      force: boolean;
      /** Everything after `--`, for the install script only. */
      scriptArgs: string[];
      options: {
        capture: boolean;
        /** Set only by `--backup`: backups are off unless the user opts in (D2). */
        backups?: BackupPolicy;
        /** Set only by `--observe`/`--observe-exclude` (D3); paths are absolute and canonical. */
        observe?: CaptureSettings["observe"];
        yes: boolean;
        allowWeakerCapture: boolean;
        name?: string;
      };
    }
  | {
      command: "uninstall";
      tool: string | undefined;
      dryRun: boolean;
      yes: boolean;
      force: boolean;
      approvedOnly: boolean;
      all: boolean;
    }
  | { command: "unclaim"; tool: string | undefined; path: string | undefined }
  | { command: "list" }
  | { command: "inspect"; tool: string | undefined; all: boolean }
  | { command: "find"; name: string | undefined }
  | { command: "trace"; tool: string | undefined; yes: boolean; allowWeakerCapture: boolean }
  | {
      command: "approve";
      tool: string | undefined;
      path: string | undefined;
      action: "remove" | "restore" | "revoke";
      yes: boolean;
    }
  | { command: "recover"; id: string | undefined; action: "inspect" | "resume" | "discard" | "purge"; yes: boolean }
  | { command: "forget"; tool: string | undefined }
  /** Without a tool, `update` replaces Tret itself. */
  | { command: "update"; tool: string | undefined; yes: boolean; allowWeakerCapture: boolean };

/** A malformed command line: the stable JSON code and the message for it. */
export type UsageError = { code: string; message: string };

export type CommandLine = {
  /** `--json` was given before `--`. Known even for a usage error, so the error can be JSON too. */
  json: boolean;
  /** `--time` was given before `--`; only dev runs act on it. */
  time: boolean;
  /** Tret's own arguments for the run log, without the global flags or the install script's arguments. */
  logArgs: string[];
} & ({ request: CommandRequest } | { error: UsageError });

type Command = Exclude<CommandRequest["command"], "version">;

type CommandRow = {
  aliases?: readonly string[];
  /** Most positional arguments accepted. Install has its own rule, because a paste is many words. */
  positionals: number;
  help: readonly string[];
};

const commands: Record<Command, CommandRow> = {
  install: {
    aliases: ["add"],
    positionals: 1,
    help: [
      `install <url>     Run an installer inside a bounded capture window and record what it changes; paste the curl | bash line when no URL is given (alias: add)`,
    ],
  },
  uninstall: {
    aliases: ["remove", "unadd"],
    positionals: 1,
    help: [
      `uninstall <tool>  Remove eligible tracked files; unsupported shell edits and other blocked scopes stay tracked (aliases: remove, unadd)`,
      `                  Package-manager and recursive managed-install cleanup are blocked (exit 5); inspect the unresolved scope for manual reconciliation. --force does not bypass this.`,
    ],
  },
  unclaim: {
    positionals: 2,
    help: [
      `unclaim <tool> <path>  Drop one record's claim on a path another record also claims, resolving a shared-owner conflict without --force (changes no files)`,
    ],
  },
  list: {
    aliases: ["show"],
    positionals: 0,
    help: [`list              Show the tools Tret is tracking (alias: show)`],
  },
  inspect: {
    positionals: 1,
    help: [
      `inspect <tool>    Show what Tret recorded for a tool without changing anything: capture confidence, owned paths, changed files, and what uninstall would do (--all lists every owned path)`,
    ],
  },
  find: {
    positionals: 1,
    help: [`find <tool>       Record candidate paths for an installed command; cleanup requires separate approval`],
  },
  trace: {
    positionals: 1,
    help: [
      `trace <tool>      Run a tracked tool in a bounded observation window and append what it writes to the record (asks first; --yes when non-interactive)`,
    ],
  },
  approve: {
    positionals: 2,
    help: [
      `approve <tool> <path> --remove|--restore|--revoke  Grant/withdraw one object approval; an owned directory covers the owned paths recorded inside it (--yes when noninteractive)`,
    ],
  },
  recover: {
    positionals: 1,
    help: [
      `recover [id]     Inspect operations/originals; --resume, --discard, or --purge of a discarded receipt requires an explicit recovery decision`,
    ],
  },
  forget: {
    positionals: 1,
    help: [`forget <tool>     Stop tracking a tool without touching its files (escape hatch for detect-only leftovers)`],
  },
  update: {
    positionals: 1,
    help: [
      `update [tool]     Update Tret to the latest release; with a tool name, re-run that tool's recorded installer`,
    ],
  },
  help: { positionals: 0, help: [] },
};

type OptionUse = {
  /** The commands that accept the option. Absent for a global option, which no command sees. */
  in?: readonly Command[];
  /** Help for this use; the command names are put in front of it. Absent when the command's own line covers it. */
  help?: readonly string[];
};

type OptionRow = {
  flag: string;
  short?: string;
  /** Placeholder for the option's value; an option without one is a switch. */
  value?: string;
  repeatable?: boolean;
  uses: readonly OptionUse[];
  /** Help column where the text starts, when it is not the usual one. */
  column?: number;
};

const options = [
  { flag: "--help", short: "-h", uses: [{ help: ["Show this help and exit"] }] },
  { flag: "--version", uses: [{ help: ["Print the running version and exit"] }] },
  {
    flag: "--json",
    uses: [
      {
        help: [
          "Emit one JSON document on stdout instead of human text (install, list, inspect, trace, approve, recover, forget, unclaim, uninstall, update)",
          "--json works before or after the command; after -- it is passed to the install script",
          "Human text and installer output go to the terminal or stderr, so a piped run stays valid JSON",
        ],
      },
    ],
  },
  {
    flag: "--force",
    uses: [
      {
        in: ["install"],
        help: [
          "replace an existing tracked install of the URL before reinstalling",
          "shell edits without a supported before-image remain blocked; names, markers and final hashes are not edit provenance",
        ],
      },
      {
        in: ["uninstall"],
        help: [
          "allow known file/symlink fingerprint mismatches at plan time; shared-owner conflicts still block",
          "unverified paths and state changes after planning still block removal",
          "delegated-removal overlap always blocks, including with --force",
        ],
      },
    ],
  },
  { flag: "--no-capture", uses: [{ in: ["install"], help: ["run the installer without attaching a capture window"] }] },
  {
    flag: "--allow-weaker-capture",
    uses: [
      {
        in: ["install", "trace", "update"],
        help: ["accept heuristic or no-window observations for this invocation; never saved/replayed"],
      },
    ],
  },
  {
    flag: "--backup",
    uses: [
      {
        in: ["install"],
        help: [
          "capture before-images of overwritten or deleted files so uninstall can restore them (off by default; eligible regular files only)",
        ],
      },
    ],
  },
  {
    flag: "--backup-size",
    value: "<bytes>",
    uses: [
      {
        in: ["install"],
        help: [
          `set the per-file before-image size limit for this install (positive integer; requires --backup; default ${DEFAULT_BACKUP_SIZE_LIMIT_BYTES} bytes, 1 MiB)`,
        ],
      },
    ],
  },
  {
    flag: "--observe",
    value: "<path>",
    repeatable: true,
    column: 26,
    uses: [{ in: ["install"], help: ["also observe this absolute path in the install's capture window (repeatable)"] }],
  },
  {
    flag: "--observe-exclude",
    value: "<path>",
    repeatable: true,
    column: 26,
    uses: [{ in: ["install"], help: ["drop one of the default capture roots for this install (repeatable)"] }],
  },
  {
    flag: "--name",
    value: "<name>",
    uses: [
      {
        in: ["install"],
        help: ["record the tool under this display name instead of the installed command's basename"],
      },
    ],
  },
  {
    flag: "--dry-run",
    uses: [
      { in: ["uninstall"], help: ["preview the same preflight without changing targets (blocked scope exits 5)"] },
    ],
  },
  {
    flag: "--approved-only",
    uses: [
      { in: ["uninstall"], help: ["request only explicitly approved effects; retain and report other candidates"] },
    ],
  },
  {
    flag: "--all",
    uses: [{ in: ["inspect", "uninstall"], help: ["list every path instead of collapsing fully owned directories"] }],
  },
  {
    flag: "--yes",
    uses: [
      { in: ["install"], help: ["required when noninteractive; otherwise skip the installer confirmation"] },
      {
        in: ["uninstall", "trace", "update"],
        help: [
          "skip the confirmation prompt",
          "install, uninstall, trace, and update <tool> require --yes in JSON mode",
          "Unsupported shell mutations/deletions refuse cleanup with exit 5 and retain the record; --force cannot bypass this",
          "Shell lines are never deleted by matching tool names, PATH text or markers; inspect reports unresolved profiles",
          "Every cleanup action needs separate object approval; tret forget drops active tracking without deleting target files",
        ],
      },
      { in: ["approve", "recover"] },
    ],
  },
  { flag: "--remove", uses: [{ in: ["approve"] }] },
  { flag: "--restore", uses: [{ in: ["approve"] }] },
  { flag: "--revoke", uses: [{ in: ["approve"] }] },
  { flag: "--resume", uses: [{ in: ["recover"] }] },
  { flag: "--discard", uses: [{ in: ["recover"] }] },
  { flag: "--purge", uses: [{ in: ["recover"] }] },
  { flag: "--", uses: [{ in: ["install"], help: ["every flag after this goes to the install script itself"] }] },
] as const satisfies readonly OptionRow[];

type Flag = (typeof options)[number]["flag"];

function optionFor(command: Command, flag: string): OptionRow | undefined {
  const rows: readonly OptionRow[] = options;
  return rows.find((row) => row.flag === flag && row.uses.some((use) => use.in?.includes(command)));
}

function commandNamed(name: string): Command | undefined {
  return (Object.keys(commands) as Command[]).find((key) => key === name || commands[key].aliases?.includes(name));
}

/**
 * Turns the arguments after the program name into one request. It has no side effects: the caller
 * turns on JSON mode, opens the run log and reports the error.
 */
export function parseCommandLine(argv: string[]): CommandLine {
  // Everything after `--` belongs to the install script, never to Tret's own flags. The global flags
  // are removed before the command is chosen, so they are never read as a command, value or selector.
  const separator = argv.indexOf("--");
  const own = separator === -1 ? argv : argv.slice(0, separator);
  const logArgs = own.filter((arg) => arg !== "--time" && arg !== "--json");
  return {
    json: own.includes("--json"),
    time: own.includes("--time"),
    logArgs,
    ...parseRequest(logArgs, separator === -1 ? undefined : argv.slice(separator + 1)),
  };
}

type Parsed = { request: CommandRequest } | { error: UsageError };

/** The arguments of one command after its flags are recognized, before values are checked. */
type Arguments = {
  positional: string[];
  /** Switches in the order given. */
  switches: string[];
  /** Options with a value in the order given. */
  values: { flag: string; value: string }[];
};

function parseRequest(args: string[], scriptArgs: string[] | undefined): Parsed {
  const first = args[0] ?? "help";
  if (first === "--version" || first === "--help" || first === "-h") {
    if (args.length > 1 || scriptArgs) return usage("cli-usage", `${first} takes no arguments`);
    return { request: { command: first === "--version" ? "version" : "help" } };
  }
  const command = commandNamed(first);
  if (!command) return usage("cli-usage", `unknown command: ${first}`);
  if (scriptArgs && !optionFor(command, "--")) return usage("cli-usage", "-- script arguments are only supported by install");

  const positional: string[] = [];
  const switches: string[] = [];
  const values: Arguments["values"] = [];
  let paste = false;
  let help = false;

  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    const option = optionFor(command, arg);
    if (option?.value) {
      const value = args[++index];
      if (value === undefined || value.startsWith("--")) return usage("cli-usage", `${arg} requires a value`);
      if (!option.repeatable && values.some((entry) => entry.flag === arg)) {
        return usage("cli-usage", `${arg} may only be provided once`);
      }
      values.push({ flag: arg, value });
      continue;
    }
    if (option) {
      switches.push(arg);
      continue;
    }
    // Pasted downloader flags and pipe text are data: install extracts a URL, never executes them.
    // Known Tret options above still work, including --yes before or after the paste.
    if (arg.startsWith("-") && !paste) return usage("cli-usage", `unknown option for ${command}: ${arg}`);
    positional.push(arg);
    if (command === "install" && positional.length === 1 && (arg === "curl" || arg === "wget")) paste = true;
  }

  const maximum = commands[command].positionals;
  if (!paste && positional.length > maximum) {
    return usage(
      "cli-usage",
      command === "install"
        ? "install takes one URL or a pasted curl/wget command; put script arguments after --"
        : `${command} takes at most ${maximum} argument${maximum === 1 ? "" : "s"}`,
    );
  }
  if (help) return { request: { command: "help" } };
  return buildRequest(command, { positional, switches, values }, scriptArgs ?? []);
}

function buildRequest(command: Command, args: Arguments, scriptArgs: string[]): Parsed {
  const has = (flag: Flag): boolean => args.switches.includes(flag);
  const [first, second] = args.positional;

  switch (command) {
    case "install":
      return installRequest(args, scriptArgs);
    case "uninstall":
      return {
        request: {
          command,
          tool: first,
          dryRun: has("--dry-run"),
          yes: has("--yes"),
          force: has("--force"),
          approvedOnly: has("--approved-only"),
          all: has("--all"),
        },
      };
    case "unclaim":
      return { request: { command, tool: first, path: second } };
    case "inspect":
      return { request: { command, tool: first, all: has("--all") } };
    case "find":
      return { request: { command, name: first } };
    case "forget":
      return { request: { command, tool: first } };
    case "trace":
    case "update":
      return {
        request: { command, tool: first, yes: has("--yes"), allowWeakerCapture: has("--allow-weaker-capture") },
      };
    case "approve": {
      const actions = (["remove", "restore", "revoke"] as const).filter((action) => has(`--${action}`));
      if (actions.length !== 1) return usage("approve-usage", "approve requires exactly one of --remove, --restore or --revoke");
      return { request: { command, tool: first, path: second, action: actions[0]!, yes: has("--yes") } };
    }
    case "recover": {
      const actions = (["resume", "discard", "purge"] as const).filter((action) => has(`--${action}`));
      if (actions.length > 1) return usage("recover-usage", "select one of --resume, --discard or --purge");
      return { request: { command, id: first, action: actions[0] ?? "inspect", yes: has("--yes") } };
    }
    case "list":
    case "help":
      return { request: { command } };
  }
}

function installRequest({ positional, switches, values }: Arguments, scriptArgs: string[]): Parsed {
  const has = (flag: Flag): boolean => switches.includes(flag);
  const all = (flag: Flag): string[] => values.filter((entry) => entry.flag === flag).map((entry) => entry.value);

  const relative = values.find(({ flag, value }) => flag.startsWith("--observe") && !value.startsWith("/"));
  if (relative) return usage("install-usage", `${relative.flag} requires an absolute path: ${relative.value}`);
  // Resolving drops a trailing slash (shell completion), which would leave the root itself uncovered.
  const include = all("--observe").map((path) => resolve(path));
  const exclude = all("--observe-exclude").map((path) => resolve(path));

  const [name] = all("--name");
  if (name !== undefined && name.trim().length === 0) return usage("install-usage", "--name requires a display name");

  // Only plain digits count: "1.5", "1e6", "-1", and "0x10" are not byte counts.
  const [size] = all("--backup-size");
  const sizeLimitBytes = size === undefined ? DEFAULT_BACKUP_POLICY.sizeLimitBytes : Number(size);
  if (size !== undefined && (!/^\d+$/.test(size) || !Number.isSafeInteger(sizeLimitBytes) || sizeLimitBytes <= 0)) {
    return usage("install-usage", `--backup-size requires a positive integer number of bytes: ${size}`);
  }
  if (size !== undefined && !has("--backup")) return usage("install-usage", "--backup-size requires --backup");

  // Switches stay in the text install searches for a URL. A flag never contains one, so they only
  // matter when the URL is missing: `install --yes` must be refused, because an empty string would
  // make install read a command from stdin with consent to run it already given.
  const echoed = switches.filter((flag) => flag !== "--allow-weaker-capture");

  return {
    request: {
      command: "install",
      url: [...positional, ...echoed].join(" "),
      force: has("--force"),
      scriptArgs,
      options: {
        capture: !has("--no-capture"),
        ...(has("--backup") ? { backups: { ...DEFAULT_BACKUP_POLICY, enabled: true, sizeLimitBytes } } : {}),
        ...(include.length > 0 || exclude.length > 0 ? { observe: { include, exclude } } : {}),
        yes: has("--yes"),
        allowWeakerCapture: has("--allow-weaker-capture"),
        ...(name === undefined ? {} : { name }),
      },
    },
  };
}

function usage(code: string, message: string): { error: UsageError } {
  return { error: { code, message } };
}

/** The Options section, one line per use of each option. */
function optionLines(): string[] {
  return options.flatMap((row: OptionRow) => {
    const label = `${row.short ? `${row.short}, ` : ""}${row.flag}${row.value ? ` ${row.value}` : ""}`;
    const width = Math.max(row.column ?? 14, label.length + 1);
    const texts = row.uses.flatMap((use) => {
      // Only a tracked-tool update takes these flags' effects, so help names that form.
      const scope = use.in ? `${use.in.map((name) => (name === "update" ? "update <tool>" : name)).join(", ")}: ` : "";
      return (use.help ?? []).map((text, index) => (index === 0 ? scope : "") + text);
    });
    return texts.map((text, index) => `\t${index === 0 ? label.padEnd(width) : " ".repeat(14)}${text}`);
  });
}

/** The full usage text printed by `help`. */
export function helpText(): string {
  const tret = SCRIPT_NAME.toLowerCase();
  return [
    `Usage`,
    `\t${tret} [--version] [--json] <command> [arguments]`,
    "",
    `${SCRIPT_NAME} records bounded installer observations; cleanup requires explicit object approvals.`,
    "",
    `Each install runs inside a bounded capture window. ${SCRIPT_NAME} reports when the window was open and how completely it covered the installer's process tree; it never runs the installed tool itself to discover lazy writes.`,
    `Linux capture attempts strace even when already root; the experimental fanotify helper is never selected automatically; macOS uses a scoped heuristic snapshot. Weaker observation requires a separate confirmation or --allow-weaker-capture for this invocation, including heuristic fallback and --no-capture. --yes alone does not accept it. Trace refuses if neither backend can attach. Capture does not sandbox the installer or scan for malware.`,
    "",
    "Capture uses bounded user and system roots. Inspect lists retained data and system paths that need manual checks.",
    `Commands`,
    ...Object.values(commands).flatMap((row) => row.help.map((line) => `\t${line}`)),
    "",
    `A <tool> argument is a display name or a record id; a name shared by several records fails and lists the ids.`,
    "",
    `--version, help, and the human list table print to stdout even when it is piped.`,
    `Command progress, prompts, and installer output stay off a piped stdout, so the pasted install command still pipes cleanly to bash.`,
    "",
    `Options`,
    ...optionLines(),
    "",
    `Exit codes (for automation; stable)`,
    `\t0  the command succeeded`,
    `\t1  the command failed`,
    `\t2  the command line was wrong`,
    `\t3  no tracked install matched the selector`,
    `\t4  several tracked installs matched; select one by record id`,
    `\t5  the command refused for missing consent/authority, unsafe scope, conflict or recovery requirements`,
    "",
    `Examples`,
    `\t${tret} install curl -fsSL https://example.com/install.sh | bash`,
    `\t${tret} install https://example.com/install.sh --name opencode -- --skip-browser`,
    `\t${tret} install https://example.com/install.sh --backup --backup-size 524288`,
    `\t${tret} install https://example.com/install.sh --yes --json`,
    `\t${tret} inspect opencode`,
    `\t${tret} inspect opencode --all`,
    `\t${tret} inspect opencode --json`,
    `\t${tret} trace opencode`,
    `\t${tret} trace opencode --yes --json`,
    `\t${tret} unclaim opencode ~/.local/bin/opencode`,
    `\t${tret} uninstall opencode --dry-run`,
    `\t${tret} uninstall opencode --yes`,
    `\t${tret} find opencode`,
    `\t${tret} forget opencode`,
    `\t${tret} list`,
    `\t${tret} update opencode`,
    `\t${tret} update`,
  ].join("\n");
}
