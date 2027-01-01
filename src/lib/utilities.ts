import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { IS_DEV } from "../constants";
import { isJsonMode } from "./json-output";
import { runLogLine } from "./runlog";

/** The controlling terminal's file descriptor, opened on first use; undefined when there is none. */
let ttyFd: number | undefined;

/** The fd of the controlling terminal for direct terminal output, or undefined when there is none. */
export function ttyOutput(): number | undefined {
  if (ttyFd === undefined) {
    try {
      ttyFd = openSync("/dev/tty", "w");
    } catch {
      // No controlling terminal (agent runs, CI): the caller falls back to stderr.
    }
  }
  return ttyFd;
}

/** The message of a thrown value, whatever was thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Prints a message; with `devOnly` the message prints only when running from source, not a compiled binary. */
export function log(message: string, devOnly = false): void {
  if (!devOnly || IS_DEV) {
    runLogLine(message);
    // stdout stays empty whenever it is not a terminal: a pasted `tret install curl ... | bash`
    // pipes tret's stdout into bash, which would execute every printed line. Write to the
    // controlling terminal instead, so the piped paste form doesn't paint every line red as
    // stderr; stderr is only the fallback for runs with no terminal at all.
    // In JSON mode stdout carries exactly one JSON document, so human lines never go there even
    // when it is a terminal; scripts read the document while the user still sees the terminal.
    if (process.stdout.isTTY && !isJsonMode()) {
      console.log(message);
    } else {
      writeTerminal(message);
    }
  }
}

/**
 * Prints read-only informational text — `--version`, `help`, and the human `list` table — to stdout
 * even when it is piped, so shell pipelines can consume it. JSON mode is unchanged: stdout carries
 * exactly one JSON document, so the line falls back to the same terminal or stderr path as `log()`.
 * Commands that run an installer or prompt must keep using `log()`; this helper is only for output
 * that is safe to feed into `bash` in the pasted `tret install curl ... | bash` form.
 */
export function info(message: string): void {
  if (isJsonMode()) {
    log(message);
    return;
  }
  runLogLine(message);
  process.stdout.write(`${message}\n`);
}

/** Writes a human line to the controlling terminal, or stderr when the run has none. */
function writeTerminal(message: string): void {
  const fd = ttyOutput();
  if (fd === undefined) {
    console.error(message);
  } else {
    writeSync(fd, `${message}\n`);
  }
}

/** Asks a yes/no question on the controlling terminal; undefined when there is no terminal to ask on. */
export function confirm(question: string): boolean | undefined {
  // JSON mode must never mix a prompt into the data stream; callers treat this as "no terminal"
  // and either require --yes or fail with a structured error.
  if (isJsonMode()) return undefined;

  let input: number;
  try {
    input = openSync("/dev/tty", "r");
  } catch {
    // No controlling terminal (agent runs, CI): the caller decides what a skipped prompt means.
    return undefined;
  }

  try {
    const out = ttyOutput();
    if (out !== undefined) {
      writeSync(out, `${question} `);
    } else {
      process.stdout.write(`${question} `);
    }
    const buffer = Buffer.alloc(256);
    for (;;) {
      let bytes: number;
      try {
        bytes = readSync(input, buffer);
      } catch {
        return undefined;
      }
      // The first read can race the terminal and return 0 before the answer arrives; retry.
      if (bytes > 0) {
        const answer = buffer.subarray(0, bytes).toString().trim().toLowerCase();
        return answer === "y" || answer === "yes";
      }
      Bun.sleepSync(20);
    }
  } finally {
    closeSync(input);
  }
}

export function validateUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `not a valid URL: ${url}`;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `install needs an http or https URL: ${url}`;
  }

  const hostname = parsed.hostname.replace(/\.$/, "");
  if (!hostname.includes(".")) {
    return `URL needs a domain with a TLD: ${url}`;
  }
}

/** Returns the first http or https URL in the text, or undefined when the text has none. */
export function extractUrl(text: string): string | undefined {
  return text.match(/https?:\/\/[^\s"'`|]+/)?.[0];
}

/** Reads one line of stdin, for pasting an install command at a prompt. */
export async function readLine(): Promise<string> {
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      const newline = text.indexOf("\n");
      if (newline !== -1) return text.slice(0, newline);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text;
}

const MAX_INSTALLER_BYTES = 4 * 1024 * 1024;

export async function fetchScript(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    const reader = response.body?.getReader();
    try {
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok || contentType.startsWith("text/html") || !reader ||
        Number(response.headers.get("content-length")) > MAX_INSTALLER_BYTES) return undefined;

      const decoder = new TextDecoder();
      let size = 0;
      let text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_INSTALLER_BYTES) return undefined;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return text.startsWith("<") || text.includes("\0") ? undefined : text;
    } finally {
      if (reader) await reader.cancel().catch(() => {});
    }
  } catch {
    return undefined;
  }
}
