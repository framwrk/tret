import { EXIT_USAGE, IS_DEV, VERSION } from "./src/constants";
import { emitJson, enableJsonMode } from "./src/lib/json-output";
import { helpText, parseCommandLine } from "./src/lib/cli-args";
import { log, info as printInfo } from "./src/lib/utilities";
import { openRunLog, watchRunLog } from "./src/lib/runlog";
import { approve } from "./src/commands/approve";
import { checkForUpdate } from "./src/lib/updatecheck";
import { fail } from "./src/lib/failure";
import { find } from "./src/commands/find";
import { forget } from "./src/commands/forget";
import { inspect } from "./src/commands/inspect";
import { install } from "./src/commands/install";
import { list } from "./src/commands/list";
import { recover } from "./src/commands/recover";
import { trace } from "./src/commands/trace";
import { unclaim } from "./src/commands/unclaim";
import { uninstall } from "./src/commands/uninstall";
import { update } from "./src/commands/update";

const start = Date.now();
const commandLine = parseCommandLine(process.argv.slice(2));

// JSON mode is decided before anything prints, so a human line can never reach stdout in a `--json` run.
if (commandLine.json) enableJsonMode();

// `--version` prints the release tag injected at build time and stops there — no logging or
// update check, so a compiled run answers instantly even when offline or stdout is piped.
if ("request" in commandLine && commandLine.request.command === "version") {
  if (commandLine.json) emitJson({ ok: true, command: "version", version: VERSION });
  else printInfo(`${VERSION}`);
  process.exit(0);
}

// Each run writes its own log under ~/.tret/logs; a failure or crash points the user at that file.
openRunLog(commandLine.logArgs);
watchRunLog();

if ("error" in commandLine) fail(commandLine.error.code, commandLine.error.message, EXIT_USAGE);
const { request } = commandLine;

switch (request.command) {
  case "install":
    await install(request.url, request.force, request.scriptArgs, request.options);
    break;

  case "uninstall":
    await uninstall(request.tool, request);
    break;

  case "list":
    await list();
    break;

  case "find":
    await find(request.name);
    break;

  case "forget":
    await forget(request.tool);
    break;

  case "inspect":
    await inspect(request.tool, { all: request.all });
    break;

  case "trace":
    await trace(request.tool, request.yes, { allowWeakerCapture: request.allowWeakerCapture });
    break;

  case "unclaim":
    await unclaim(request.tool, request.path);
    break;

  case "approve":
    await approve(request.tool, request.path, request.action, request.yes);
    break;

  case "recover":
    await recover(request.id, request.action, request.yes);
    break;

  case "update":
    await update(request.tool, request.yes, request.allowWeakerCapture);
    break;

  case "help": {
    const usage = helpText();
    if (commandLine.json) emitJson({ ok: true, command: "help", usage });
    else for (const line of usage.split("\n")) printInfo(line);
    break;
  }
}

// Every compiled run checks once a day for a newer release and prints a notice when one
// exists; the check caches its result, so most runs only read it. Dev runs skip the check,
// and `update` replaces the binary itself, so checking right after would be redundant.
if (!IS_DEV && request.command !== "update" && request.command !== "help") {
  await checkForUpdate();
}

// `--time` is a dev-only flag: timing a compiled binary is meaningless, so built runs ignore it.
if (IS_DEV && commandLine.time) {
  const time = Date.now() - start;

  log(`\n${time}ms taken`, true);
}
