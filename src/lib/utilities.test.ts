import { describe, expect, test } from "bun:test";
import { extractUrl, fetchScript } from "./utilities";

describe("extractUrl", () => {
  test("reads the URL from a pasted curl command", () => {
    expect(extractUrl("curl -fsSL https://mytool.ai/v2/install | bash")).toBe("https://mytool.ai/v2/install");
  });

  test("stops at the pipe of a quoted paste", () => {
    expect(extractUrl(`curl -fsSL 'https://omp.sh/install' | sh`)).toBe("https://omp.sh/install");
  });

  test("returns a bare URL unchanged", () => {
    expect(extractUrl("https://tret.framwrk.com/scripts/install.sh")).toBe("https://tret.framwrk.com/scripts/install.sh");
  });

  test("returns undefined for text without a URL", () => {
    expect(extractUrl("curl | bash")).toBeUndefined();
    expect(extractUrl("")).toBeUndefined();
  });
});

test("installer fetch counts streamed bytes even without a Content-Length", async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(65);
  let count = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (request) => new URL(request.url).pathname === "/small"
      ? new Response("#!/bin/sh\nexit 0\n")
      : new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (count++ === 5) controller.close();
            else controller.enqueue(chunk);
          },
        })),
  });
  try {
    const root = `http://127.0.0.1:${server.port}`;
    expect(await fetchScript(root + "/small")).toBe("#!/bin/sh\nexit 0\n");
    expect(await fetchScript(root + "/large")).toBeUndefined();
  } finally {
    server.stop(true);
  }
});
