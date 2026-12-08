import { DEFAULT_BACKUP_POLICY, DEFAULT_BACKUP_SIZE_LIMIT_BYTES } from "./src/lib/store";
import { EXIT_USAGE, IS_DEV, SCRIPT_NAME, VERSION } from "./src/constants";
import { emitJson, enableJsonMode } from "./src/lib/json-output";
import { extractBackupSizeFlag, extractNameFlag, install, parseObserveFlags } from "./src/commands/install";
import { log, info as printInfo } from "./src/lib/utilities";
import { openRunLog, watchRunLog } from "./src/lib/runlog";
import { approve } from "./src/commands/approve";
import { checkForUpdate } from "./src/lib/updatecheck";
import { fail } from "./src/lib/failure";
import { find } from "./src/commands/find";
import { forget } from "./src/commands/forget";
import { inspect } from "./src/commands/inspect";
import { list } from "./src/commands/list";
import { normalizeCliArgs } from "./src/lib/cli-args";
import { recover } from "./src/commands/recover";
import { trace } from "./src/commands/trace";
import { unclaim } from "./src/commands/unclaim";
import { uninstall } from "./src/commands/uninstall";
import { update } from "./src/commands/update";

// Everything after `--` belongs to the install script, never to Tret's own flags. `--time` is a
// dev-only flag: timing a compiled binary is meaningless, so built runs ignore it. `--json` is
// global, so it is removed here — before the command is chosen — rather than read as a command or a
// selector; installer arguments after `--` are left untouched.
const argv = process.argv.slice(2);
const separator = argv.indexOf("--");
const preSeparator = separator === -1 ? argv : argv.slice(0, separator);
const jsonMode = preSeparator.includes("--json");
const rawOwnArgs = preSeparator.filter((arg) => arg !== "--time" && arg !== "--json");
const scriptArgs = separator === -1 ? [] : argv.slice(separator + 1);

// JSON mode is decided before anything prints, so a human line can never reach stdout in a `--json` run.
if (jsonMode) enableJsonMode();
const parsed = normalizeCliArgs(rawOwnArgs, separator !== -1);
if ("error" in parsed) {
  openRunLog(rawOwnArgs);
  watchRunLog();
  fail("cli-usage", parsed.error, EXIT_USAGE);
}
const ownArgs = parsed.args;
const command = ownArgs[0];

const timed = IS_DEV && preSeparator.includes("--time");

const start = Date.now();

// `--version` prints the release tag injected at build time and stops there — no logging or
// update check, so a compiled run answers instantly even when offline or stdout is piped.
if (command === "--version") {
  if (jsonMode) emitJson({ ok: true, command: "version", version: VERSION });
  else printInfo(`${VERSION}`);
  process.exit(0);
}

// Each run writes its own log under ~/.tret/logs; a failure or crash points the user at that file.
openRunLog(rawOwnArgs);
watchRunLog();

switch (command) {
  case "add":
  case "install": {
    // The pre-`--` line, joined, is the URL or a pasted `curl ... | bash` command. Tret-only flags
    // are removed first so a flag value can never end up inside the URL text.
    const observed = parseObserveFlags(ownArgs.slice(1).filter((arg) => arg !== "--allow-weaker-capture"));
    if ("error" in observed) fail("install-usage", observed.error, EXIT_USAGE);
    const named = extractNameFlag(observed.rest);
    if ("error" in named) fail("install-usage", named.error, EXIT_USAGE);
    const backupSize = extractBackupSizeFlag(named.rest);
    if ("error" in backupSize) fail("install-usage", backupSize.error, EXIT_USAGE);
    const backupsEnabled = ownArgs.includes("--backup");
    // `--backup-size` only means something when backups are on, so using it alone is a usage error
    // rather than a silently ignored flag.
    if (backupSize.sizeLimitBytes !== undefined && !backupsEnabled) {
      fail("install-usage", "--backup-size requires --backup", EXIT_USAGE);
    }
    await install(backupSize.rest.join(" "), ownArgs.includes("--force"), scriptArgs, {
      capture: !ownArgs.includes("--no-capture"),
      // D2: backups are off unless the user opts in; a captured before-image makes restore reachable.
      // `--backup-size` sets the per-file before-image limit for this install; without it the
      // documented default (1 MiB) stays in force.
      backups: backupsEnabled
        ? {
            ...DEFAULT_BACKUP_POLICY,
            enabled: true,
            sizeLimitBytes: backupSize.sizeLimitBytes ?? DEFAULT_BACKUP_POLICY.sizeLimitBytes,
          }
        : undefined,
      // D3: --observe/--observe-exclude scope this one install; an empty scope keeps the defaults.
      observe: observed.scope.include.length > 0 || observed.scope.exclude.length > 0 ? observed.scope : undefined,
      yes: ownArgs.includes("--yes"),
      allowWeakerCapture: ownArgs.includes("--allow-weaker-capture"),
      ...(named.name === undefined ? {} : { name: named.name }),
    });
    break;
  }

  case "unadd":
  case "remove":
  case "uninstall":
    await uninstall(ownArgs[1], ownArgs.includes("--dry-run"), ownArgs.includes("--yes"), ownArgs.includes("--force"), ownArgs.includes("--approved-only"), ownArgs.includes("--all"));
    break;

  case "show":
  case "list":
    await list();
    break;

  case "find":
    await find(ownArgs[1]);
    break;

  case "forget":
    await forget(ownArgs[1]);
    break;

  case "inspect":
    await inspect(ownArgs[1], { all: ownArgs.includes("--all") });
    break;

  case "trace":
    await trace(ownArgs[1], ownArgs.includes("--yes"), { allowWeakerCapture: ownArgs.includes("--allow-weaker-capture") });
    break;

  case "unclaim":
    await unclaim(ownArgs[1], ownArgs[2]);
    break;

  case "approve": {
    const remove = ownArgs.includes("--remove");
    const restore = ownArgs.includes("--restore");
    const revoke = ownArgs.includes("--revoke");
    if (Number(remove) + Number(restore) + Number(revoke) !== 1) fail("approve-usage", "approve requires exactly one of --remove, --restore or --revoke", EXIT_USAGE);
    await approve(ownArgs[1], ownArgs[2], revoke ? "revoke" : restore ? "restore" : "remove", ownArgs.includes("--yes"));
    break;
  }

  case "recover": {
    if (["--resume", "--discard", "--purge"].filter(flag => ownArgs.includes(flag)).length > 1) fail("recover-usage", "select one of --resume, --discard or --purge", EXIT_USAGE);
    await recover(ownArgs[1], ownArgs.includes("--resume") ? "resume" : ownArgs.includes("--discard") ? "discard" : ownArgs.includes("--purge") ? "purge" : "inspect", ownArgs.includes("--yes"));
    break;
  }

  case "update":
    // `tret update <tool>` updates one tracked tool by re-running its recorded installer; a bare
    // `tret update` updates Tret itself, so the argument selects which workflow runs. The selector
    // is the first non-flag argument, so `update --yes` never names a tool called `--yes`.
    await update(ownArgs.slice(1).find((arg) => !arg.startsWith("--")), ownArgs.includes("--yes"), ownArgs.includes("--allow-weaker-capture"));
    break;

  case "help":
  case "-h":
  case "--help":
    help();
    break;

  default:
    help();
}

// Every compiled run checks once a day for a newer release and prints a notice when one
// exists; the check caches its result, so most runs only read it. Dev runs skip the check,
// and `update` replaces the binary itself, so checking right after would be redundant.
if (!IS_DEV && command !== "update" && command !== "help" && command !== "--help" && command !== "-h") {
  await checkForUpdate();
}

if (timed) {
  const time = Date.now() - start;

  log(`\n${time}ms taken`, true);
}

function help(): void {
  const lines: string[] = [];
  const info = (line: string): void => {
    lines.push(line);
  };
  info(`Usage`);
  info(`\t${SCRIPT_NAME.toLowerCase()} [--version] [--json] <command> [arguments]`);
  info("");
  info(`${SCRIPT_NAME} records bounded installer observations; cleanup requires explicit object approvals.`);
  info("");
  info(
    `Each install runs inside a bounded capture window. ${SCRIPT_NAME} reports when the window was open and how completely it covered the installer's process tree; it never runs the installed tool itself to discover lazy writes.`,
  );
  info(
    `Linux capture attempts strace even when already root; the experimental fanotify helper is never selected automatically; macOS uses a scoped heuristic snapshot. Weaker observation requires a separate confirmation or --allow-weaker-capture for this invocation, including heuristic fallback and --no-capture. --yes alone does not accept it. Trace refuses if neither backend can attach. Capture does not sandbox the installer or scan for malware.`,
  );
  info("");
  info("Capture uses bounded user and system roots. Inspect lists retained data and system paths that need manual checks.");
  info(`Commands`);
  info(
    `\tinstall <url>     Run an installer inside a bounded capture window and record what it changes; paste the curl | bash line when no URL is given (alias: add)`,
  );
  info(
    `\tuninstall <tool>  Remove eligible tracked files; unsupported shell edits and other blocked scopes stay tracked (aliases: remove, unadd)`,
  );
  info(`\t                  Package-manager and recursive managed-install cleanup are blocked (exit 5); inspect the unresolved scope for manual reconciliation. --force does not bypass this.`);
  info(
    `\tunclaim <tool> <path>  Drop one record's claim on a path another record also claims, resolving a shared-owner conflict without --force (changes no files)`,
  );
  info(`\tlist              Show the tools Tret is tracking (alias: show)`);
  info(`\tinspect <tool>    Show what Tret recorded for a tool without changing anything: capture confidence, owned paths, changed files, and what uninstall would do (--all lists every owned path)`);
  info(`\tfind <tool>       Record candidate paths for an installed command; cleanup requires separate approval`);
  info(`\ttrace <tool>      Run a tracked tool in a bounded observation window and append what it writes to the record (asks first; --yes when non-interactive)`);
  info(`\tapprove <tool> <path> --remove|--restore|--revoke  Grant/withdraw one object approval; an owned directory covers the owned paths recorded inside it (--yes when noninteractive)`);
  info(`\trecover [id]     Inspect operations/originals; --resume, --discard, or --purge of a discarded receipt requires an explicit recovery decision`);
  info(`\tforget <tool>     Stop tracking a tool without touching its files (escape hatch for detect-only leftovers)`);
  info(`\tupdate [tool]     Update Tret to the latest release; with a tool name, re-run that tool's recorded installer`);
  info("");
  info(`A <tool> argument is a display name or a record id; a name shared by several records fails and lists the ids.`);
  info("");
  info(`--version, help, and the human list table print to stdout even when it is piped.`);
  info(`Command progress, prompts, and installer output stay off a piped stdout, so the pasted install command still pipes cleanly to bash.`);
  info("");
  info(`Options`);
  info(`\t-h, --help    Show this help and exit`);
  info(`\t--version     Print the running version and exit`);
  info(
    `\t--json        Emit one JSON document on stdout instead of human text (install, list, inspect, trace, approve, recover, forget, unclaim, uninstall, update)`,
  );
  info(`\t              --json works before or after the command; after -- it is passed to the install script`);
  info(`\t              Human text and installer output go to the terminal or stderr, so a piped run stays valid JSON`);
  info(`\t--force       install: replace an existing tracked install of the URL before reinstalling`);
  info(`\t              shell edits without a supported before-image remain blocked; names, markers and final hashes are not edit provenance`);
  info(`\t              uninstall: allow known file/symlink fingerprint mismatches at plan time; shared-owner conflicts still block`);
  info(`\t              unverified paths and state changes after planning still block removal`);
  info(`\t              delegated-removal overlap always blocks, including with --force`);
  info(`\t--no-capture  install: run the installer without attaching a capture window`);
  info(`\t--allow-weaker-capture install, trace, update <tool>: accept heuristic or no-window observations for this invocation; never saved/replayed`);
  info(
    `\t--backup      install: capture before-images of overwritten or deleted files so uninstall can restore them (off by default; eligible regular files only)`,
  );
  info(
    `\t--backup-size <bytes> install: set the per-file before-image size limit for this install (positive integer; requires --backup; default ${DEFAULT_BACKUP_SIZE_LIMIT_BYTES} bytes, 1 MiB)`,
  );
  info(`\t--observe <path>          install: also observe this absolute path in the install's capture window (repeatable)`);
  info(`\t--observe-exclude <path>  install: drop one of the default capture roots for this install (repeatable)`);
  info(`\t--name <name> install: record the tool under this display name instead of the installed command's basename`);
  info(`\t--dry-run     uninstall: preview the same preflight without changing targets (blocked scope exits 5)`);
  info(`\t--approved-only uninstall: request only explicitly approved effects; retain and report other candidates`);
  info(`\t--all         inspect, uninstall: list every path instead of collapsing fully owned directories`);
  info(`\t--yes         install: required when noninteractive; otherwise skip the installer confirmation`);
  info(`\t              uninstall, trace, update <tool>: skip the confirmation prompt`);
  info(`\t              install, uninstall, trace, and update <tool> require --yes in JSON mode`);
  info(`\t              Unsupported shell mutations/deletions refuse cleanup with exit 5 and retain the record; --force cannot bypass this`);
  info(`\t              Shell lines are never deleted by matching tool names, PATH text or markers; inspect reports unresolved profiles`);
  info(`\t              Every cleanup action needs separate object approval; tret forget drops active tracking without deleting target files`);
  info(`\t--            install: every flag after this goes to the install script itself`);
  info("");
  info(`Exit codes (for automation; stable)`);
  info(`\t0  the command succeeded`);
  info(`\t1  the command failed`);
  info(`\t2  the command line was wrong`);
  info(`\t3  no tracked install matched the selector`);
  info(`\t4  several tracked installs matched; select one by record id`);
  info(`\t5  the command refused for missing consent/authority, unsafe scope, conflict or recovery requirements`);
  info("");
  info(`Examples`);
  info(`\t${SCRIPT_NAME.toLowerCase()} install curl -fsSL https://example.com/install.sh | bash`);
  info(`\t${SCRIPT_NAME.toLowerCase()} install https://example.com/install.sh --name opencode -- --skip-browser`);
  info(`\t${SCRIPT_NAME.toLowerCase()} install https://example.com/install.sh --backup --backup-size 524288`);
  info(`\t${SCRIPT_NAME.toLowerCase()} install https://example.com/install.sh --yes --json`);
  info(`\t${SCRIPT_NAME.toLowerCase()} inspect opencode`);
  info(`\t${SCRIPT_NAME.toLowerCase()} inspect opencode --all`);
  info(`\t${SCRIPT_NAME.toLowerCase()} inspect opencode --json`);
  info(`\t${SCRIPT_NAME.toLowerCase()} trace opencode`);
  info(`\t${SCRIPT_NAME.toLowerCase()} trace opencode --yes --json`);
  info(`\t${SCRIPT_NAME.toLowerCase()} unclaim opencode ~/.local/bin/opencode`);
  info(`\t${SCRIPT_NAME.toLowerCase()} uninstall opencode --dry-run`);
  info(`\t${SCRIPT_NAME.toLowerCase()} uninstall opencode --yes`);
  info(`\t${SCRIPT_NAME.toLowerCase()} find opencode`);
  info(`\t${SCRIPT_NAME.toLowerCase()} forget opencode`);
  info(`\t${SCRIPT_NAME.toLowerCase()} list`);
  info(`\t${SCRIPT_NAME.toLowerCase()} update opencode`);
  info(`\t${SCRIPT_NAME.toLowerCase()} update`);
  if (jsonMode) emitJson({ ok: true, command: "help", usage: lines.join("\n") });
  else for (const line of lines) printInfo(line);
}
