import type { CaseDetection, Platform } from "./types";
import { LINUX_PLATFORM, MACOS_PLATFORM, caseSensitiveForPaths } from "./index";
import { describe, expect, test } from "bun:test";

// The pre-rewrite macOS tables, copied here verbatim so the platform seam is provably equivalent.
const LEGACY_SNAPSHOT_ROOTS = ["/opt/homebrew/bin", "/usr/local/bin"];

const LEGACY_SEARCH_DIRS_IN_HOME = [
  ".cache",
  ".config",
  ".local/bin",
  ".local/share",
  ".local/state",
  "Library/Application Support",
  "Library/Caches",
  "Library/Containers",
  "Library/HTTPStorages",
  "Library/LaunchAgents",
  "Library/Logs",
  "Library/Preferences",
  "Library/Saved Application State",
  "Library/WebKit",
];

const LEGACY_SHARED_IN_HOME = [
  ".config",
  ".cache",
  ".local",
  ".local/bin",
  ".local/lib",
  ".local/share",
  ".local/state",
  ".ssh",
  ".zshrc.d",
  "Applications",
  "Library",
  "bin",
  "go",
  "go/bin",
];

const LEGACY_SHARED_ABSOLUTE = [
  "/",
  "/Applications",
  "/Library",
  "/bin",
  "/etc",
  "/opt",
  "/opt/homebrew",
  "/opt/homebrew/bin",
  "/sbin",
  "/tmp",
  "/usr",
  "/usr/bin",
  "/usr/lib",
  "/usr/local",
  "/usr/local/bin",
  "/usr/local/lib",
  "/usr/local/share",
  "/usr/share",
  "/var",
];

const LEGACY_RC_FILES = [".zshrc", ".zprofile", ".zshenv", ".bashrc", ".bash_profile", ".profile"];

describe("platform tables", () => {
  test("macOS preserves the pre-rewrite snapshot and search roots", () => {
    expect(MACOS_PLATFORM.scopeRoots).toEqual(LEGACY_SNAPSHOT_ROOTS);
    expect(MACOS_PLATFORM.searchRootsAbsolute).toEqual(LEGACY_SNAPSHOT_ROOTS);
    expect(MACOS_PLATFORM.searchRootsInHome).toEqual(LEGACY_SEARCH_DIRS_IN_HOME);
  });

  test("macOS keeps volatile ~/Library roots out of the capture scope (D3 revision, defect #2)", () => {
    const capture = MACOS_PLATFORM.captureRootsInHome;
    expect(capture).toContain(".config");
    expect(capture).toContain(".local/bin");
    expect(capture).toContain(".local/lib");
    expect(capture).toContain(".local/share");
    expect(capture).toContain(".local/state");
    expect(capture).toContain("Library/Application Support");
    expect(capture).toContain("Library/LaunchAgents");
    for (const dropped of [
      ".cache",
      "Library/Caches",
      "Library/Containers",
      "Library/HTTPStorages",
      "Library/Logs",
      "Library/Preferences",
      "Library/Saved Application State",
      "Library/WebKit",
    ]) {
      expect(capture).not.toContain(dropped);
    }
  });

  test("macOS preserves the pre-rewrite uninstall guards", () => {
    expect(MACOS_PLATFORM.sharedAbsolute).toEqual(LEGACY_SHARED_ABSOLUTE);
    expect(MACOS_PLATFORM.sharedInHome).toEqual(LEGACY_SHARED_IN_HOME);
  });

  test("macOS preserves the pre-rewrite shell config files", () => {
    const homeFiles = MACOS_PLATFORM.shellConfigs.filter((config) => config.scope === "home").map((config) => config.path);
    expect(homeFiles).toEqual(LEGACY_RC_FILES);
    expect(MACOS_PLATFORM.shellConfigs.every((config) => config.kind === "file")).toBe(true);
  });

  test("Linux replaces the macOS-only surfaces with XDG and package-manager roots", () => {
    expect(LINUX_PLATFORM.scopeRoots).toEqual(["/usr/bin", "/usr/local/bin"]);
    expect(LINUX_PLATFORM.sharedAbsolute).not.toContain("/Applications");
    expect(LINUX_PLATFORM.sharedAbsolute).not.toContain("/opt/homebrew");
    expect(LINUX_PLATFORM.searchRootsInHome).toContain(".config/systemd/user");
    expect(LINUX_PLATFORM.searchRootsInHome).toContain(".local/share/applications");
    expect(LINUX_PLATFORM.searchRootsInHome).toContain(".cargo/bin");
  });

  test("Linux shell configs are per-shell and include fish and /etc/profile.d", () => {
    const paths = LINUX_PLATFORM.shellConfigs.map((config) => config.path);
    expect(paths).toContain(".bash_login");
    expect(paths).toContain(".config/fish/config.fish");

    const profileD = LINUX_PLATFORM.shellConfigs.find((config) => config.path === "/etc/profile.d");
    expect(profileD).toMatchObject({ scope: "absolute", kind: "directory" });
  });

  test("case behavior keeps each OS default only as the last resort (D10)", () => {
    expect(MACOS_PLATFORM.case.defaultCaseSensitive).toBe(false);
    expect(LINUX_PLATFORM.case.defaultCaseSensitive).toBe(true);
    // The detector reads the filesystem, so both tables share the same probe.
    expect(MACOS_PLATFORM.case.detect).toBe(LINUX_PLATFORM.case.detect);
  });

  test("one record-wide case flag: any sensitive path wins, otherwise an insensitive path decides (D10)", () => {
    expect(caseSensitiveForPaths(probingPlatform({ "/a": "insensitive", "/b": "sensitive" }, false), ["/a", "/b"])).toBe(true);
    expect(caseSensitiveForPaths(probingPlatform({ "/a": "insensitive" }, true), ["/a"])).toBe(false);
    // Unprobed paths defer to the probed ones, and an all-unknown (or empty) set to the default.
    expect(caseSensitiveForPaths(probingPlatform({ "/a": "sensitive" }, false), ["/a", "/b"])).toBe(true);
    expect(caseSensitiveForPaths(probingPlatform({}, false), ["/a"])).toBe(false);
    expect(caseSensitiveForPaths(probingPlatform({}, true), [])).toBe(true);
  });
});

/** A platform whose case probe answers from a map, for exercising the record-wide reduction (D10). */
function probingPlatform(answers: Record<string, CaseDetection>, defaultCaseSensitive: boolean): Platform {
  return {
    ...MACOS_PLATFORM,
    case: { defaultCaseSensitive, detect: (path) => answers[path] ?? "unknown" },
  };
}
