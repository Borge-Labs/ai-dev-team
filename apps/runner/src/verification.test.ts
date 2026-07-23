import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { containerVerificationArgv, diffDerivedVerificationCommands, hasTestFailureEvidence, isEnvironmentVerificationFailure, plannedVerificationCommands, verificationEnv, VerificationCommandError } from "./verification.js";

describe("verificationEnv", () => {
  it("strips credential-shaped vars but keeps normal ones", () => {
    const prev = { ...process.env };
    try {
      Object.assign(process.env, {
        DATABASE_URL: "postgres://x", DEEPSEEK_API_KEY: "sk", GITHUB_PRIVATE_KEY: "k",
        GITEA_HTTP_PASSWORD: "p", AI_DEV_TEAM_SECRET_KEY: "s", NODE_ENV: "test"
      });
      const env = verificationEnv();
      for (const stripped of ["DATABASE_URL", "DEEPSEEK_API_KEY", "GITHUB_PRIVATE_KEY", "GITEA_HTTP_PASSWORD", "AI_DEV_TEAM_SECRET_KEY"]) {
        expect(env[stripped]).toBeUndefined();
      }
      expect(env.NODE_ENV).toBe("test");
      expect(env.PATH).toBeDefined();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
      Object.assign(process.env, prev);
    }
  });
});

describe("plannedVerificationCommands", () => {
  it("detects npm install, build, and typecheck commands", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "package-lock.json"), "{}\n");
      await writeFile(join(workspace, "package.json"), JSON.stringify({
        scripts: {
          build: "astro build",
          typecheck: "tsc --noEmit"
        }
      }));

      await expect(plannedVerificationCommands(workspace)).resolves.toEqual([
        expect.objectContaining({ label: "install", command: "npm", args: ["ci", "--legacy-peer-deps", "--include=dev", "--no-audit", "--no-fund"] }),
        expect.objectContaining({ label: "build", command: "npm", args: ["run", "build"] }),
        expect.objectContaining({ label: "typecheck", command: "npm", args: ["run", "typecheck"] })
      ]);
    });
  });

  it("derives lint and unit test scripts so the repo's own suite is a runner-observed gate", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFile(join(workspace, "package.json"), JSON.stringify({
        scripts: {
          build: "tsc -b",
          typecheck: "tsc --noEmit",
          lint: "eslint .",
          test: "vitest run"
        }
      }));

      await expect(plannedVerificationCommands(workspace)).resolves.toEqual([
        expect.objectContaining({ label: "install", command: "pnpm" }),
        expect.objectContaining({ label: "build", command: "pnpm", args: ["run", "build"] }),
        expect.objectContaining({ label: "typecheck", command: "pnpm", args: ["run", "typecheck"] }),
        expect.objectContaining({ label: "lint", command: "pnpm", args: ["run", "lint"] }),
        expect.objectContaining({ label: "test", command: "pnpm", args: ["run", "test"] })
      ]);
    });
  });

  it("uses npm install when npm verification exists without a lockfile", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "package.json"), JSON.stringify({
        scripts: {
          build: "vite build"
        }
      }));

      await expect(plannedVerificationCommands(workspace)).resolves.toEqual([
        expect.objectContaining({ label: "install", command: "npm", args: ["install", "--legacy-peer-deps", "--include=dev", "--no-audit", "--no-fund"] }),
        expect.objectContaining({ label: "build", command: "npm", args: ["run", "build"] })
      ]);
    });
  });

  it("does not treat package installation alone as verification", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "package.json"), JSON.stringify({
        scripts: {
          format: "prettier --write ."
        }
      }));

      await expect(plannedVerificationCommands(workspace)).resolves.toEqual([]);
    });
  });

  it("prefers pnpm when a pnpm lockfile is present", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFile(join(workspace, "package.json"), JSON.stringify({
        scripts: {
          build: "vite build"
        }
      }));

      await expect(plannedVerificationCommands(workspace)).resolves.toEqual([
        expect.objectContaining({ label: "install", command: "pnpm", args: ["install", "--frozen-lockfile"] }),
        expect.objectContaining({ label: "build", command: "pnpm", args: ["run", "build"] })
      ]);
    });
  });

  it("fails clearly when Playwright E2E is declared without the browser runner target", async () => {
    await withEnv("AI_DEV_TEAM_PLAYWRIGHT_PREINSTALLED", "", async () => {
      await withWorkspace(async (workspace) => {
        await writeFile(join(workspace, "package-lock.json"), "{}\n");
        await writeFile(join(workspace, "playwright.config.mjs"), "export default {};\n");
        await writeFile(join(workspace, "package.json"), JSON.stringify({
          scripts: {
            build: "astro build",
            "test:e2e": "npm run build && playwright test",
            "test:e2e:ci": "playwright test"
          },
          devDependencies: {
            "@playwright/test": "^1.61.1"
          }
        }));

        await expect(plannedVerificationCommands(workspace)).rejects.toThrow(/AI_DEV_TEAM_RUNNER_TARGET=browser/);
      });
    });
  });

  it("fails clearly for an implicit Playwright config without the browser runner target", async () => {
    await withEnv("AI_DEV_TEAM_PLAYWRIGHT_PREINSTALLED", "", async () => {
      await withWorkspace(async (workspace) => {
        await writeFile(join(workspace, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
        await writeFile(join(workspace, "playwright.config.ts"), "export default {};\n");
        await writeFile(join(workspace, "package.json"), JSON.stringify({
          scripts: {
            build: "vite build"
          },
          devDependencies: {
            "@playwright/test": "^1.61.1"
          }
        }));

        await expect(plannedVerificationCommands(workspace)).rejects.toThrow(/AI_DEV_TEAM_RUNNER_TARGET=browser/);
      });
    });
  });

  it("skips Playwright browser install when the runner image preinstalls browsers", async () => {
    await withEnv("AI_DEV_TEAM_PLAYWRIGHT_PREINSTALLED", "1", async () => {
      await withWorkspace(async (workspace) => {
        await writeFile(join(workspace, "package-lock.json"), "{}\n");
        await writeFile(join(workspace, "playwright.config.mjs"), "export default {};\n");
        await writeFile(join(workspace, "package.json"), JSON.stringify({
          scripts: {
            build: "astro build",
            "test:e2e:ci": "playwright test"
          },
          devDependencies: {
            "@playwright/test": "^1.61.1"
          }
        }));

        const commands = await plannedVerificationCommands(workspace);
        expect(commands).toEqual([
          expect.objectContaining({ label: "install", command: "npm" }),
          expect.objectContaining({ label: "build", command: "npm", args: ["run", "build"] }),
          expect.objectContaining({ label: "test:e2e:ci", command: "npm", args: ["run", "test:e2e:ci"] })
        ]);
        expect(commands.map((command) => command.label)).not.toContain("playwright-install");
      });
    });
  });

  it("returns no commands for non-JavaScript workspaces", async () => {
    await withWorkspace(async (workspace) => {
      await expect(plannedVerificationCommands(workspace)).resolves.toEqual([]);
    });
  });

  it("uses operator-configured commands instead of auto-detection", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
      const configured = [{ label: "pytest", command: "python", args: ["-m", "pytest", "tests/unit"], timeoutMs: 120_000 }];

      await expect(plannedVerificationCommands(workspace, { configured })).resolves.toEqual(configured);
    });
  });

  it("derives python checks from the workspace diff when no scripts are detectable", async () => {
    await withWorkspace(async (workspace) => {
      const workspaceDiff = [
        "diff --git a/pkg/mod.py b/pkg/mod.py",
        "--- a/pkg/mod.py",
        "+++ b/pkg/mod.py",
        "diff --git a/tests/test_mod.py b/tests/test_mod.py",
        "--- a/tests/test_mod.py",
        "+++ b/tests/test_mod.py"
      ].join("\n");

      const commands = await plannedVerificationCommands(workspace, { workspaceDiff });
      expect(commands.map((command) => command.label)).toEqual(["py_compile", "pytest:tests/test_mod.py"]);
    });
  });

  it("auto-detects Django checkouts for diff-derived tests", async () => {
    await withWorkspace(async (workspace) => {
      await mkdir(join(workspace, "django"), { recursive: true });
      await writeFile(join(workspace, "django", "__init__.py"), "");
      await mkdir(join(workspace, "tests", "migrations"), { recursive: true });
      await writeFile(join(workspace, "tests", "runtests.py"), "");
      await writeFile(join(workspace, "tests", "migrations", "test_operations.py"), "");
      const workspaceDiff = [
        "diff --git a/django/db/models/base.py b/django/db/models/base.py",
        "--- a/django/db/models/base.py",
        "+++ b/django/db/models/base.py",
        "diff --git a/tests/migrations/test_operations.py b/tests/migrations/test_operations.py",
        "--- a/tests/migrations/test_operations.py",
        "+++ b/tests/migrations/test_operations.py"
      ].join("\n");

      const commands = await plannedVerificationCommands(workspace, { workspaceDiff });
      expect(commands.map((command) => command.label)).toEqual(["py_compile", "runtests:migrations.test_operations"]);
    });
  });

  it("does not derive diff commands when node scripts are detected", async () => {
    await withWorkspace(async (workspace) => {
      await writeFile(join(workspace, "package-lock.json"), "{}\n");
      await writeFile(join(workspace, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
      const workspaceDiff = "diff --git a/pkg/mod.py b/pkg/mod.py\n--- a/pkg/mod.py\n+++ b/pkg/mod.py";

      const commands = await plannedVerificationCommands(workspace, { workspaceDiff });
      expect(commands.map((command) => command.label)).toEqual(["install", "build"]);
    });
  });
});

describe("isEnvironmentVerificationFailure", () => {
  const failure = (label: string, stderr: string) =>
    new VerificationCommandError({ label, command: "sh", args: [], timeoutMs: 1000 }, "", stderr, 10, new Error("exit 1"));

  it("classifies pytest import/collection failures as environment", () => {
    expect(isEnvironmentVerificationFailure(failure("pytest:tests/test_x.py", "ImportError: No module named 'astropy'"))).toBe(true);
    expect(isEnvironmentVerificationFailure(failure("pytest:tests/test_x.py", "ERROR tests/test_x.py - ModuleNotFoundError"))).toBe(true);
  });

  it("keeps real pytest assertion failures authoritative", () => {
    expect(isEnvironmentVerificationFailure(failure("pytest:tests/test_x.py", "FAILED tests/test_x.py::test_y - AssertionError: 1 != 2"))).toBe(false);
  });

  it("never classifies syntax/build commands as environment", () => {
    expect(isEnvironmentVerificationFailure(failure("py_compile", "ImportError: No module named 'astropy'"))).toBe(false);
    expect(isEnvironmentVerificationFailure(failure("build", "ModuleNotFoundError"))).toBe(false);
  });

  it("classifies repro-runner load failures (pytest or vitest) as environment", () => {
    expect(isEnvironmentVerificationFailure(failure("repro", "Error: Cannot find module 'vitest'"))).toBe(true);
    expect(isEnvironmentVerificationFailure(failure("repro", "Error: failed to load config from vitest.config.ts"))).toBe(true);
    expect(isEnvironmentVerificationFailure(failure("repro", "AssertionError: expected allow to be block"))).toBe(false);
  });

  it("classifies runner cannot-find-tests output as environment", () => {
    expect(isEnvironmentVerificationFailure(failure("repro", "No test files found, exiting with code 1\nfilter: repro/x.test.ts"))).toBe(true);
    expect(isEnvironmentVerificationFailure(failure("repro", "No tests found, exiting with code 1"))).toBe(true);
    expect(isEnvironmentVerificationFailure(failure("pytest:tests/test_x.py", "===== no tests ran in 0.01s ====="))).toBe(true);
  });

  it("classifies spawn failures as environment for every label", () => {
    const enoent = Object.assign(new Error("spawn pnpm ENOENT"), { code: "ENOENT" });
    const error = new VerificationCommandError({ label: "install", command: "pnpm", args: ["install"], timeoutMs: 1000 }, "", "", 3, enoent);
    expect(error.spawnErrorCode).toBe("ENOENT");
    expect(error.stderr).toContain("spawn pnpm ENOENT");
    expect(isEnvironmentVerificationFailure(error)).toBe(true);
  });

  it("does not treat numeric exit codes as spawn failures", () => {
    const exited = Object.assign(new Error("Command failed"), { code: 1 });
    const error = new VerificationCommandError({ label: "install", command: "pnpm", args: ["install"], timeoutMs: 1000 }, "", "ERR_PNPM_LOCKFILE", 200, exited);
    expect(error.spawnErrorCode).toBeNull();
    expect(isEnvironmentVerificationFailure(error)).toBe(false);
  });
});

describe("diffDerivedVerificationCommands", () => {
  const diff = (...files: string[]) => files.map((file) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}`).join("\n");

  it("derives django runtests labels from touched test files", () => {
    const commands = diffDerivedVerificationCommands([diff("django/db/models/base.py", "tests/migrations/test_operations.py")], "django");
    expect(commands.map((command) => command.label)).toEqual(["py_compile", "runtests:migrations.test_operations"]);
    const runtests = commands[1];
    expect(runtests.command).toBe("python");
    expect(runtests.args).toEqual(["tests/runtests.py", "--parallel", "1", "migrations.test_operations"]);
  });

  it("keeps pytest file targets for the default style", () => {
    const commands = diffDerivedVerificationCommands([diff("pkg/mod.py", "tests/test_mod.py")]);
    expect(commands.map((command) => command.label)).toEqual(["py_compile", "pytest:tests/test_mod.py"]);
  });

  it("emits no django runtests command when touched tests are outside tests/", () => {
    const commands = diffDerivedVerificationCommands([diff("django/utils/timezone.py")], "django");
    expect(commands.map((command) => command.label)).toEqual(["py_compile"]);
  });
});

describe("containerVerificationArgv", () => {
  it("wraps commands in podman exec with the prepared PATH", () => {
    const argv = containerVerificationArgv(
      "ai-dev-team-verify-abc",
      { label: "runtests:migrations.test_operations", command: "python", args: ["tests/runtests.py", "--parallel", "1", "migrations.test_operations"], timeoutMs: 1000 },
      { image: "sweb.env.py.x86_64.deadbeef:latest" }
    );
    expect(argv.command).toBe("podman");
    expect(argv.args).toEqual([
      "exec",
      "--workdir", "/testbed",
      "-e", "PATH=/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "-e", "CI=1",
      "ai-dev-team-verify-abc",
      "python", "tests/runtests.py", "--parallel", "1", "migrations.test_operations"
    ]);
  });

  it("honors a custom envPath", () => {
    const argv = containerVerificationArgv(
      "c1",
      { label: "repro", command: "python", args: ["x.py"], timeoutMs: 1000 },
      { image: "img", envPath: "/custom/bin" }
    );
    expect(argv.args).toContain("PATH=/custom/bin");
  });
});

describe("container verification failure classification", () => {
  it("treats runtests load failures as environment, real failures as authoritative", () => {
    const failure = (label: string, stderr: string) =>
      new VerificationCommandError({ label, command: "python", args: [], timeoutMs: 1000 }, "", stderr, 10, new Error("exit 1"));
    expect(isEnvironmentVerificationFailure(failure("runtests:migrations.test_x", "ModuleNotFoundError: No module named 'django'"))).toBe(true);
    expect(isEnvironmentVerificationFailure(failure("runtests:migrations.test_x", "FAILED (failures=2)"))).toBe(false);
  });

  it("classifies container setup failures as environment via the string code", () => {
    const cause = Object.assign(new Error("verification container setup failed: pip exploded"), { code: "CONTAINER_SETUP" });
    const error = new VerificationCommandError({ label: "build", command: "python", args: [], timeoutMs: 1000 }, "", "pip exploded", 10, cause);
    expect(error.spawnErrorCode).toBe("CONTAINER_SETUP");
    expect(isEnvironmentVerificationFailure(error)).toBe(true);
  });
});

describe("hasTestFailureEvidence", () => {
  const failure = (stdout: string, stderr = "") =>
    new VerificationCommandError({ label: "repro", command: "sh", args: [], timeoutMs: 1000 }, stdout, stderr, 10, new Error("exit 1"));

  it("accepts runner output that shows tests ran and failed", () => {
    expect(hasTestFailureEvidence(failure("Test Files  1 failed (1)\n Tests  6 failed | 8 passed (14)"))).toBe(true);
    expect(hasTestFailureEvidence(failure("FAILED tests/test_x.py::test_y - AssertionError"))).toBe(true);
    expect(hasTestFailureEvidence(failure("not ok 1 - blocks bun publish"))).toBe(true);
  });

  it("rejects exit-1 output with no failing test", () => {
    expect(hasTestFailureEvidence(failure("", "No test files found, exiting with code 1"))).toBe(false);
    expect(hasTestFailureEvidence(failure("===== no tests ran in 0.01s ====="))).toBe(false);
    expect(hasTestFailureEvidence(failure("", "unknown option '--bogus'"))).toBe(false);
  });
});

async function withWorkspace(run: (workspace: string) => Promise<void>): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), "ai-dev-team-verification-test-"));
  try {
    await mkdir(workspace, { recursive: true });
    await run(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function withEnv(name: string, value: string, run: () => Promise<void>): Promise<void> {
  const previous = process.env[name];
  process.env[name] = value;
  try {
    await run();
  } finally {
    if (previous === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = previous;
    }
  }
}
