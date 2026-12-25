import { describe, expect, test } from "bun:test";
import { helpText, parseCommandLine } from "./cli-args";
import type { CommandRequest } from "./cli-args";

const URL = "https://example.com/install.sh";

function request(...argv: string[]): CommandRequest {
  const line = parseCommandLine(argv);
  if ("error" in line) throw new Error(`${argv.join(" ")}: ${line.error.message}`);
  return line.request;
}

function error(...argv: string[]): { code: string; message: string } | undefined {
  const line = parseCommandLine(argv);
  return "error" in line ? line.error : undefined;
}

function installRequest(...argv: string[]): Extract<CommandRequest, { command: "install" }> {
  const parsed = request("install", ...argv);
  if (parsed.command !== "install") throw new Error(`parsed as ${parsed.command}`);
  return parsed;
}

describe("choosing a command", () => {
  test("aliases name the same command", () => {
    for (const [alias, command] of [
      ["add", "install"],
      ["remove", "uninstall"],
      ["unadd", "uninstall"],
      ["show", "list"],
    ]) {
      expect(request(alias!)).toEqual(request(command!));
    }
  });

  test("help is the default, and wins over a valid command", () => {
    for (const argv of [[], ["help"], ["--help"], ["-h"], ["uninstall", "x", "--help"], ["approve", "-h"], ["list", "-h"]]) {
      expect(request(...argv)).toEqual({ command: "help" });
    }
  });

  test("--version and --help stand alone", () => {
    expect(request("--version")).toEqual({ command: "version" });
    expect(error("--version", "x")).toEqual({ code: "cli-usage", message: "--version takes no arguments" });
    expect(error("-h", "--")).toEqual({ code: "cli-usage", message: "-h takes no arguments" });
  });

  test("unknown commands and options are refused, even with --help", () => {
    for (const name of ["nope", "--yes", "constructor"]) {
      expect(error(name)).toEqual({ code: "cli-usage", message: `unknown command: ${name}` });
    }
    expect(error("list", "--all")).toEqual({ code: "cli-usage", message: "unknown option for list: --all" });
    expect(error("update", "--yess", "--help")?.message).toBe("unknown option for update: --yess");
  });

  test("extra positional arguments are refused", () => {
    expect(error("list", "x")?.message).toBe("list takes at most 0 arguments");
    expect(error("inspect", "x", "y")?.message).toBe("inspect takes at most 1 argument");
    expect(error("unclaim", "x", "y", "z")?.message).toBe("unclaim takes at most 2 arguments");
    expect(error("install", URL, "extra")?.message).toBe(
      "install takes one URL or a pasted curl/wget command; put script arguments after --",
    );
  });
});

describe("global flags", () => {
  test("--json and --time work on either side of the command and never reach it", () => {
    for (const argv of [["--json", "--time", "inspect", "x"], ["inspect", "x", "--time", "--json"]]) {
      expect(parseCommandLine(argv)).toEqual({
        json: true,
        time: true,
        logArgs: ["inspect", "x"],
        request: { command: "inspect", tool: "x", all: false },
      });
    }
  });

  test("a usage error still reports JSON mode and what to log", () => {
    expect(parseCommandLine(["nope", "--json"])).toEqual({
      json: true,
      time: false,
      logArgs: ["nope"],
      error: { code: "cli-usage", message: "unknown command: nope" },
    });
  });
});

describe("selectors and switches", () => {
  test("flags may come before or after the selector", () => {
    const expected: CommandRequest = {
      command: "uninstall",
      tool: "x",
      dryRun: true,
      yes: false,
      force: true,
      approvedOnly: false,
      all: false,
    };
    expect(request("uninstall", "--dry-run", "x", "--force")).toEqual(expected);
    expect(request("uninstall", "x", "--force", "--dry-run")).toEqual(expected);
  });

  test("each uninstall switch sets its own field", () => {
    const off = { command: "uninstall", tool: "x", dryRun: false, yes: false, force: false, approvedOnly: false, all: false };
    for (const [flag, field] of [
      ["--dry-run", "dryRun"],
      ["--yes", "yes"],
      ["--force", "force"],
      ["--approved-only", "approvedOnly"],
      ["--all", "all"],
    ]) {
      expect(request("uninstall", "x", flag!)).toEqual({ ...off, [field!]: true } as CommandRequest);
    }
  });

  test("a flag is never mistaken for a selector or path", () => {
    expect(request("update", "--yes")).toEqual({ command: "update", tool: undefined, yes: true, allowWeakerCapture: false });
    expect(request("uninstall", "--yes")).toMatchObject({ tool: undefined, yes: true });
    expect(request("inspect", "--all")).toEqual({ command: "inspect", tool: undefined, all: true });
    expect(request("recover", "--yes")).toEqual({ command: "recover", id: undefined, action: "inspect", yes: true });
    expect(request("approve", "x", "--remove")).toEqual({
      command: "approve",
      tool: "x",
      path: undefined,
      action: "remove",
      yes: false,
    });
  });

  test("approve needs exactly one action", () => {
    for (const action of ["remove", "restore", "revoke"]) {
      expect(request("approve", "x", "/p", `--${action}`)).toMatchObject({ tool: "x", path: "/p", action });
    }
    const refusal = { code: "approve-usage", message: "approve requires exactly one of --remove, --restore or --revoke" };
    expect(error("approve", "x", "/p")).toEqual(refusal);
    expect(error("approve", "x", "/p", "--remove", "--revoke")).toEqual(refusal);
  });

  test("recover takes at most one action", () => {
    expect(request("recover")).toMatchObject({ id: undefined, action: "inspect" });
    for (const action of ["resume", "discard", "purge"]) {
      expect(request("recover", `--${action}`, "id")).toMatchObject({ id: "id", action });
    }
    expect(error("recover", "id", "--resume", "--purge")).toEqual({
      code: "recover-usage",
      message: "select one of --resume, --discard or --purge",
    });
  });
});

describe("install", () => {
  test("a bare URL captures, without backups, scope or consent", () => {
    expect(installRequest(URL)).toEqual({
      command: "install",
      url: URL,
      force: false,
      scriptArgs: [],
      options: { capture: true, yes: false, allowWeakerCapture: false },
    });
  });

  test("arguments after -- go to the script and never to Tret", () => {
    const line = parseCommandLine(["install", URL, "--", "--yes", "--json", "--time", "--", "--help"]);
    expect(line).toMatchObject({ json: false, time: false, logArgs: ["install", URL] });
    expect(line).toMatchObject({ request: { scriptArgs: ["--yes", "--json", "--time", "--", "--help"], options: { yes: false } } });
    expect(error("uninstall", "x", "--", "--force")).toEqual({
      code: "cli-usage",
      message: "-- script arguments are only supported by install",
    });
  });

  test("a pasted downloader line keeps its own flags while Tret's still work around it", () => {
    for (const argv of [
      ["--allow-weaker-capture", "--name", "x", "curl", "--proto", "=https", "-fsSL", URL, "|", "sudo", "bash"],
      ["curl", "--proto", "=https", "-fsSL", URL, "|", "sudo", "bash", "--name", "x", "--allow-weaker-capture"],
    ]) {
      const parsed = installRequest(...argv);
      expect(parsed.url).toBe(`curl --proto =https -fsSL ${URL} | sudo bash`);
      expect(parsed.options).toMatchObject({ name: "x", allowWeakerCapture: true });
    }
    expect(installRequest("wget", "-qO-", URL, "--yes").options.yes).toBe(true);
    // Only the first positional starts a paste; a flag's value does not.
    expect(error("install", "--name", "curl", URL, "-f")?.message).toBe("unknown option for install: -f");
  });

  test("consent without a URL is not an empty request, which would read a command from stdin", () => {
    expect(installRequest().url).toBe("");
    expect(installRequest("--allow-weaker-capture", "--name", "x").url).toBe("");
    expect(installRequest("--yes").url).toBe("--yes");
  });

  test("--backup-size sets the before-image limit and requires --backup", () => {
    expect(installRequest(URL, "--backup-size", "4096", "--backup").options.backups).toEqual({
      enabled: true,
      sizeLimitBytes: 4096,
    });
    expect(installRequest(URL, "--backup").options.backups).toEqual({ enabled: true, sizeLimitBytes: 1024 * 1024 });
    expect(error("install", URL, "--backup-size", "4096")).toEqual({
      code: "install-usage",
      message: "--backup-size requires --backup",
    });
  });

  test("--backup-size rejects anything but a positive safe integer", () => {
    for (const value of ["abc", "0", "-1", "1.5", "1e6", "0x10", "9007199254740992", ""]) {
      expect(error("install", "--backup", "--backup-size", value)).toEqual({
        code: "install-usage",
        message: `--backup-size requires a positive integer number of bytes: ${value}`,
      });
    }
  });

  test("--observe and --observe-exclude repeat and are canonicalized", () => {
    const parsed = installRequest(
      ...["curl", "-fsSL", URL, "--observe", "/srv/a", "--observe", "/srv/b/", "--observe-exclude", "/usr/local/bin"],
    );
    // The trailing slash is canonicalized so the root itself stays covered.
    expect(parsed.options.observe).toEqual({ include: ["/srv/a", "/srv/b"], exclude: ["/usr/local/bin"] });
    expect(parsed.url).toBe(`curl -fsSL ${URL}`);
    for (const flag of ["--observe", "--observe-exclude"]) {
      expect(error("install", URL, flag, "var/log")).toEqual({
        code: "install-usage",
        message: `${flag} requires an absolute path: var/log`,
      });
    }
  });

  test("--name needs a visible name", () => {
    expect(installRequest(URL, "--name", "my tool").options.name).toBe("my tool");
    for (const value of ["", "  "]) {
      expect(error("install", URL, "--name", value)).toEqual({
        code: "install-usage",
        message: "--name requires a display name",
      });
    }
  });

  test("an option with a value needs one, and only the scope flags repeat", () => {
    for (const flag of ["--name", "--backup-size", "--observe", "--observe-exclude"]) {
      const missing = { code: "cli-usage", message: `${flag} requires a value` };
      expect(error("install", URL, flag)).toEqual(missing);
      expect(error("install", URL, flag, "--yes")).toEqual(missing);
    }
    for (const flag of ["--name", "--backup-size"]) {
      expect(error("install", URL, flag, "1", flag, "2")).toEqual({
        code: "cli-usage",
        message: `${flag} may only be provided once`,
      });
    }
  });
});

test("the Options help names exactly the commands that accept each flag", () => {
  const names = ["install", "uninstall", "unclaim", "list", "inspect", "find", "trace", "approve", "recover", "forget", "update"];
  const help = helpText();
  const documented = new Map<string, string[]>();
  let flag = "";
  for (const line of help.slice(help.indexOf("\nOptions\n"), help.indexOf("\nExit codes")).split("\n")) {
    flag = line.match(/^\t(--[a-z-]+)/)?.[1] ?? flag;
    const scope = line.match(/^\t(?:--[a-z-]+(?: <[a-z]+>)?)? +((?:[a-z]+(?: <tool>)?, )*[a-z]+(?: <tool>)?): /)?.[1];
    if (scope) documented.set(flag, [...(documented.get(flag) ?? []), ...scope.replaceAll(" <tool>", "").split(", ")]);
  }
  expect(documented.size).toBe(12);

  for (const [name, scopes] of documented) {
    const accepting = names.filter((command) => !error(command, name, "1")?.message.startsWith("unknown option"));
    // The approve line documents its own --yes; recover's consent refusal names it.
    const elsewhere = name === "--yes" ? ["approve", "recover"] : [];
    expect({ name, commands: accepting }).toEqual({
      name,
      commands: names.filter((command) => scopes.includes(command) || elsewhere.includes(command)),
    });
  }
  for (const action of ["--remove", "--restore", "--revoke", "--resume", "--discard", "--purge"]) expect(help).toContain(action);
});
