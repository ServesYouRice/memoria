import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  ACTION_FULL_SUITE,
  ACTION_NONE,
  ACTION_RELATED,
  canvasSpeedReminder,
  classifyFilePath,
  defaultVitestRunner,
  determineTestAction,
  executeTestAction,
  getChangedFilesFromGit,
  parsePrePushInput,
  resolveVitestBin,
} from "../../scripts/pre-push-test-selector.mjs";

describe("Pre-push Test Selector (IMP-050)", () => {
  describe("Path Classification", () => {
    it.each([
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "tsconfig.json",
      "tsconfig.node.json",
      "vitest.config.ts",
      "vitest.routes-coverage.config.ts",
      "tests/setup.ts",
      "tests/setup-happy-dom.ts",
      "prisma/schema.prisma",
      "generated/prisma/client/index.js",
      ".husky/pre-push",
      "scripts/pre-push-test-selector.mjs",
      "scripts/gate.mjs",
      "next.config.mjs",
      "eslint.config.js",
      ".eslintrc.json",
      "server.ts",
    ])("classifies global configuration file '%s' as 'global'", (file) => {
      expect(classifyFilePath(file)).toBe("global");
    });

    it.each([
      "README.md",
      "docs/architecture.md",
      "implementation/KANBAN.md",
      "implementation/tasks/IMP-050.md",
      "LICENSE",
      ".gitignore",
      ".prettierrc",
      ".prettierignore",
      ".editorconfig",
      ".agents/rules.md",
      "notes.txt",
    ])("classifies documentation/non-code file '%s' as 'doc'", (file) => {
      expect(classifyFilePath(file)).toBe("doc");
    });

    it.each([
      "src/app/api/v1/workspaces/route.ts",
      "src/lib/api/auth.ts",
      "tests/api/tenant-owned-routes.test.ts",
      "tests/unit/client-ip.test.ts",
      "src/components/Canvas.tsx",
      "src/styles/globals.css",
    ])("classifies ordinary code/test file '%s' as 'code'", (file) => {
      expect(classifyFilePath(file)).toBe("code");
    });

    it("handles Windows backslashes in paths safely", () => {
      expect(classifyFilePath("src\\app\\api\\v1\\workspaces\\route.ts")).toBe(
        "code",
      );
      expect(classifyFilePath("implementation\\tasks\\IMP-050.md")).toBe("doc");
      expect(classifyFilePath("tests\\setup.ts")).toBe("global");
    });

    it("handles paths containing spaces and shell metacharacters safely", () => {
      expect(
        classifyFilePath("src/components/My Component with spaces.tsx"),
      ).toBe("code");
      expect(classifyFilePath("docs/specs/v1.0 ($draft & final).md")).toBe(
        "doc",
      );
      expect(classifyFilePath("src/file;rm -rf;.ts")).toBe("code");
    });

    it.each([
      ".github/dependabot.yml",
      "Dockerfile",
      "docker-compose.yml",
      ".env.example",
    ])(
      "classifies '%s' as 'global' because it has no module graph to relate tests to",
      (file) => {
        expect(classifyFilePath(file)).toBe("global");
      },
    );
  });

  describe("Determine Test Action", () => {
    it("returns ACTION_NONE when file list is empty", () => {
      expect(determineTestAction([])).toEqual({ action: ACTION_NONE });
    });

    it("returns ACTION_NONE for documentation-only changes", () => {
      const result = determineTestAction([
        "README.md",
        "implementation/KANBAN.md",
        ".gitignore",
      ]);
      expect(result.action).toBe(ACTION_NONE);
      expect(result.reason).toMatch(/documentation-only/i);
    });

    it("returns ACTION_FULL_SUITE if any global configuration file is changed", () => {
      const result = determineTestAction([
        "src/lib/api/auth.ts",
        "package.json",
        "README.md",
      ]);
      expect(result.action).toBe(ACTION_FULL_SUITE);
      expect(result.reason).toMatch(/global configuration/i);
    });

    it("returns ACTION_RELATED with only code files when ordinary source/test changes occur", () => {
      const result = determineTestAction([
        "src/lib/api/auth.ts",
        "tests/unit/auth.test.ts",
        "README.md",
      ]);
      expect(result.action).toBe(ACTION_RELATED);
      expect(result.files).toEqual([
        "src/lib/api/auth.ts",
        "tests/unit/auth.test.ts",
      ]);
    });
  });

  describe("Pre-push Input Parsing", () => {
    it("parses valid pre-push stdin tuples", () => {
      const input = `refs/heads/feature 1234567890123456789012345678901234567890 refs/heads/feature abcdef1234567890abcdef1234567890abcdef12\n`;
      const parsed = parsePrePushInput(input);
      expect(parsed).toEqual([
        {
          localRef: "refs/heads/feature",
          localSha: "1234567890123456789012345678901234567890",
          remoteRef: "refs/heads/feature",
          remoteSha: "abcdef1234567890abcdef1234567890abcdef12",
        },
      ]);
    });

    it("returns empty array for empty or whitespace input", () => {
      expect(parsePrePushInput("")).toEqual([]);
      expect(parsePrePushInput("   \n  ")).toEqual([]);
    });
  });

  describe("Git Diff and Base Resolution", () => {
    const zeroSha = "0000000000000000000000000000000000000000";
    const localSha = "1111111111111111111111111111111111111111";
    const remoteSha = "2222222222222222222222222222222222222222";

    it("returns empty array for branch deletion (localSha is zero)", () => {
      const tuple = {
        localRef: "refs/heads/feature",
        localSha: zeroSha,
        remoteRef: "refs/heads/feature",
        remoteSha,
      };
      const files = getChangedFilesFromGit(tuple);
      expect(files).toEqual([]);
    });

    it("diffs against remoteSha when remoteSha is a valid commit", () => {
      const mockGitRunner = vi
        .fn()
        .mockReturnValue("src/lib/api/auth.ts\nREADME.md\n");
      const tuple = {
        localRef: "refs/heads/feature",
        localSha,
        remoteRef: "refs/heads/feature",
        remoteSha,
      };

      const files = getChangedFilesFromGit(tuple, mockGitRunner);
      expect(files).toEqual(["src/lib/api/auth.ts", "README.md"]);
      expect(mockGitRunner).toHaveBeenCalledWith([
        "diff",
        "--name-only",
        remoteSha,
        localSha,
      ]);
    });

    it("resolves merge-base against candidate base when pushing new branch (remoteSha is zero)", () => {
      const mockBase = "3333333333333333333333333333333333333333";
      const mockGitRunner = vi.fn().mockImplementation((args: string[]) => {
        if (args[0] === "merge-base") {
          if (args[1] === "origin/main") return `${mockBase}\n`;
          throw new Error("not found");
        }
        if (args[0] === "diff") {
          return "src/components/Button.tsx\n";
        }
        return "";
      });

      const tuple = {
        localRef: "refs/heads/new-feature",
        localSha,
        remoteRef: "refs/heads/new-feature",
        remoteSha: zeroSha,
      };

      const files = getChangedFilesFromGit(tuple, mockGitRunner);
      expect(files).toEqual(["src/components/Button.tsx"]);
      expect(mockGitRunner).toHaveBeenCalledWith([
        "merge-base",
        "origin/main",
        localSha,
      ]);
      expect(mockGitRunner).toHaveBeenCalledWith([
        "diff",
        "--name-only",
        mockBase,
        localSha,
      ]);
    });

    it("returns null (fallback to full suite) when merge-base cannot be resolved for new branch", () => {
      const mockGitRunner = vi.fn().mockImplementation((args: string[]) => {
        if (args[0] === "merge-base") {
          throw new Error("no merge base found");
        }
        return "";
      });

      const tuple = {
        localRef: "refs/heads/orphan-branch",
        localSha,
        remoteRef: "refs/heads/orphan-branch",
        remoteSha: zeroSha,
      };

      const files = getChangedFilesFromGit(tuple, mockGitRunner);
      expect(files).toBeNull();
    });

    it("returns null (fallback to full suite) when git diff command throws", () => {
      const mockGitRunner = vi.fn().mockImplementation(() => {
        throw new Error("git error");
      });

      const tuple = {
        localRef: "refs/heads/feature",
        localSha,
        remoteRef: "refs/heads/feature",
        remoteSha,
      };

      const files = getChangedFilesFromGit(tuple, mockGitRunner);
      expect(files).toBeNull();
    });
  });

  describe("Command Execution and Argument Safety", () => {
    it("skips Vitest execution when action is ACTION_NONE", () => {
      const mockRunner = vi.fn();
      const code = executeTestAction({ action: ACTION_NONE }, mockRunner);
      expect(code).toBe(0);
      expect(mockRunner).not.toHaveBeenCalled();
    });

    it("passes files safely as argument array to vitest related without shell string interpolation", () => {
      const mockRunner = vi.fn().mockReturnValue(0);
      const files = [
        "src/file with spaces.ts",
        "src/file;dangerous$(whoami).ts",
      ];

      const code = executeTestAction(
        { action: ACTION_RELATED, files },
        mockRunner,
      );

      expect(code).toBe(0);
      expect(mockRunner).toHaveBeenCalledWith([
        "related",
        "--run",
        "--passWithNoTests",
        "src/file with spaces.ts",
        "src/file;dangerous$(whoami).ts",
      ]);
    });

    it("reports a related-test failure without re-running the full suite", () => {
      const mockRunner = vi.fn().mockReturnValue(1);

      const code = executeTestAction(
        { action: ACTION_RELATED, files: ["src/lib/api/auth.ts"] },
        mockRunner,
      );

      expect(code).toBe(1);
      expect(mockRunner).toHaveBeenCalledTimes(1);
      expect(mockRunner).toHaveBeenCalledWith([
        "related",
        "--run",
        "--passWithNoTests",
        "src/lib/api/auth.ts",
      ]);
    });

    it("runs full test suite when action is ACTION_FULL_SUITE", () => {
      const mockRunner = vi.fn().mockReturnValue(0);
      const code = executeTestAction({ action: ACTION_FULL_SUITE }, mockRunner);

      expect(code).toBe(0);
      expect(mockRunner).toHaveBeenCalledWith(["run"]);
    });
  });

  describe("Default Vitest Runner", () => {
    it("resolves the vitest entry point to an existing JS file", () => {
      const bin = resolveVitestBin();
      expect(bin).toMatch(/\.m?js$/);
      expect(existsSync(bin)).toBe(true);
    });

    it("spawns vitest successfully on this platform", () => {
      // Regression guard: spawning the `pnpm.cmd` shim with `shell: false`
      // fails with EINVAL on Windows since the CVE-2024-27980 fix, which made
      // every pre-push run report a test failure without running any test.
      expect(defaultVitestRunner(["--version"])).toBe(0);
    });
  });

  describe("canvasSpeedReminder", () => {
    it("names the speed check for pushes that change the canvas", () => {
      for (const file of [
        "src/features/canvas/components/CanvasItemLayer.tsx",
        "src\\features\\canvas\\viewport-budget.ts",
        "tests/perf/budgets.ts",
      ])
        expect(canvasSpeedReminder(["README.md", file])).toContain(
          "pnpm gate perf",
        );
    });

    it("stays quiet for everything else", () => {
      expect(
        canvasSpeedReminder([
          "src/app/api/v1/canvases/route.ts",
          "src/features/canvas/lib/geometry.test.ts",
          "docs/operations/resource-budgets.md",
        ]),
      ).toBeNull();
    });
  });
});
