import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("the publish job depends on strictly accepted native artifacts", () => {
  const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const [build, release] = workflow.split(/^ {2}release:\s*$/m);
  expect(release).toMatch(/^ {4}needs: build$/m);
  const steps = build!.split(/^ {6}- /m);
  const corpus = steps.findIndex((step) => step.includes("bun scripts/artifact-acceptance.ts"));
  const linux = steps.findIndex((step) => step.includes("bun scripts/linux-acceptance.ts"));
  const upload = steps.findIndex((step) => step.includes("uses: actions/upload-artifact@"));
  expect(corpus).toBeGreaterThan(0);
  expect(linux).toBeGreaterThan(corpus);
  expect(upload).toBeGreaterThan(linux);
  expect(steps[corpus]).not.toMatch(/\bif:|continue-on-error:/);
  expect(steps[linux]).toMatch(/if: startsWith\(matrix\.target, 'linux-'\)/);
  expect(steps[linux]).toContain("bash scripts/privileged-e2e.sh");
  expect(steps[linux]).toContain('TRET_ACCEPTANCE_STRICT: "1"');
  expect(steps[linux]).not.toMatch(/continue-on-error:|\|\|/);
  expect(release).not.toMatch(/always\(\)|continue-on-error:/);
});

test("the tag reaches release scripts as data and the built version is checked", () => {
  const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const shell = workflow.split(/^ {6}- /m).map((step) => step.split(/\n {8}run: /)[1] ?? "").join("\n");
  expect(shell).not.toContain("github.ref_name");
  expect(shell).toContain('bash scripts/validate-release.sh "$TRET_RELEASE_TAG"');
  expect(shell).toContain('gh release create "$TAG"');
  expect(shell).toContain("--verify-tag");
  expect(shell).toContain("process.env.TRET_RELEASE_TAG");
});
