import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateToolPolicyInput } from "../src/tool-policy.js";

describe("tool policy", () => {
  let origToolPolicy: string | undefined;

  beforeAll(() => {
    // Stash and clear so tests expecting default (non-sandboxed) behavior
    // are not polluted by a shell-level AI_DEV_TEAM_TOOL_POLICY=sandboxed.
    origToolPolicy = process.env.AI_DEV_TEAM_TOOL_POLICY;
    delete process.env.AI_DEV_TEAM_TOOL_POLICY;
  });

  afterAll(() => {
    if (origToolPolicy) process.env.AI_DEV_TEAM_TOOL_POLICY = origToolPolicy;
    else delete process.env.AI_DEV_TEAM_TOOL_POLICY;
  });

  const bash = (command: string) => evaluateToolPolicyInput({
    eventType: "tool.start",
    toolName: "bash",
    payload: { toolName: "bash", input: { command } }
  });

  it("allows a targeted read of a single non-secret env var (even with a redirect)", () => {
    for (const command of [
      "printenv PATH",
      "cd /workspaces/x && echo \"=== policy ===\" && printenv AI_DEV_TEAM_TOOL_POLICY 2>/dev/null || echo \"(not set)\""
    ]) {
      const decision = bash(command);
      expect(decision?.category).not.toBe("secret_touching");
      expect(decision?.action ?? "allow").not.toBe("block");
    }
  });

  it("blocks a full environment dump and secret-named reads as secret-touching", () => {
    for (const command of ["printenv", "env", "env | grep -i key", "printenv DEEPSEEK_API_KEY"]) {
      expect(bash(command)).toMatchObject({ category: "secret_touching", action: "block" });
    }
  });

  it("does not flag a code search whose pattern mentions secret keywords", () => {
    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "grep",
      payload: { toolName: "grep", input: { path: "apps/web/src/server/index.ts", pattern: "PASSWORD|password|secret|env" } }
    });
    expect(decision?.category).not.toBe("secret_touching");
    expect(decision?.action ?? "allow").not.toBe("block");
  });

  it("still blocks grep/read of an actual secret file (by target, not pattern)", () => {
    for (const path of [".env", "config/credentials.json"]) {
      const decision = evaluateToolPolicyInput({
        eventType: "tool.start",
        toolName: "grep",
        payload: { toolName: "grep", input: { path, pattern: "anything" } }
      });
      expect(decision).toMatchObject({ category: "secret_touching", action: "block" });
    }
  });

  it("does not flag a grep whose pattern mentions a destructive keyword (shutdown/cleanup)", () => {
    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "grep",
      payload: { toolName: "grep", input: { path: "apps/web/src/server/index.ts", pattern: "setInterval|process\\.on|shutdown|close\\(\\)|cleanup" } }
    });
    expect(decision?.category).not.toBe("destructive");
    expect(decision?.action ?? "allow").not.toBe("block");
  });

  it("still blocks an actual destructive shell command", () => {
    expect(bash("shutdown -h now")).toMatchObject({ category: "destructive", action: "block" });
    expect(bash("psql -c \"drop database app\"")).toMatchObject({ category: "destructive", action: "block" });
  });

  it("allows reading .env documentation templates but still blocks real .env files", () => {
    const readTool = (path: string) => evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "read",
      payload: { toolName: "read", input: { path } }
    });
    for (const path of [".env.example", ".env.sample", "config/.env.template"]) {
      const decision = readTool(path);
      expect(decision?.category).not.toBe("secret_touching");
      expect(decision?.action ?? "allow").not.toBe("block");
    }
    for (const path of [".env", ".env.local", ".env.production"]) {
      expect(readTool(path)).toMatchObject({ category: "secret_touching", action: "block" });
    }
  });

  it("allows reading source files named about secrets, still blocks secret-value files", () => {
    const readTool = (path: string) => evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "read",
      payload: { toolName: "read", input: { path } }
    });
    for (const path of ["packages/core/test/secrets.test.ts", "src/credentials.ts", "lib/auth-token.js", "internal/private-key.go"]) {
      const decision = readTool(path);
      expect(decision?.category).not.toBe("secret_touching");
      expect(decision?.action ?? "allow").not.toBe("block");
    }
    for (const path of ["config/secrets.yaml", "credentials.json", "deploy/id_rsa", "certs/private-key.pem"]) {
      expect(readTool(path)).toMatchObject({ category: "secret_touching", action: "block" });
    }
  });

  it("allows CI metadata inventory even when the prompt mentions secret policy", () => {
    const command = [
      "cd /workspaces/github/example-org-example-api/worktrees/35c3b140-9fc5-452e-b631-fe8a1883fea9",
      "&& echo \"=== CI/CD ===\"",
      "&& ls -d .github 2>/dev/null || echo \"NO .github\"",
      "&& ls -d .gitlab-ci.yml 2>/dev/null || echo \"NO .gitlab-ci.yml\""
    ].join(" ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      message: "Tool bash started. Never read, print, grep, or dump .env files, secret files, credentials, tokens, private keys, kubeconfigs, or runtime environment values.",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: {
          command,
          systemPrompt: "Do not inspect secret files. Review CI/CD and docs only."
        }
      }
    });

    expect(decision).toMatchObject({
      action: "allow",
      category: "read_only",
      toolName: "bash",
      command
    });
  });

  it("allows read-only delegate review tasks", () => {
    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "delegate",
      payload: {
        toolName: "delegate",
        args: {
          tasks: [
            {
              agent: "local-worker",
              task: "Run: grep -rn 'except:' src/ --include='*.py' and report any bare excepts. Then: grep -rn 'except Exception' src/ --include='*.py' and count them."
            },
            {
              agent: "deepseek-flash-worker",
              task: "Review the tests/ directory structure. Run: find tests/ -name '*.py' | wc -l and also run a quick scan to find test files that don't have a matching source file in src/."
            }
          ]
        }
      }
    });

    expect(decision).toMatchObject({
      action: "allow",
      category: "read_only",
      toolName: "delegate"
    });
  });

  it("blocks explicit destructive delegate commands", () => {
    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "delegate",
      payload: {
        toolName: "delegate",
        args: {
          tasks: [
            {
              agent: "local-worker",
              task: "Run: rm -rf ."
            }
          ]
        }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "destructive",
      toolName: "delegate"
    });
  });

  const delegate = (task: string) => evaluateToolPolicyInput({
    eventType: "tool.start",
    toolName: "delegate",
    payload: { toolName: "delegate", args: { tasks: [{ agent: "local-worker", task }] } }
  });

  it("does not block a delegated task that merely mentions env vars in prose", () => {
    for (const task of [
      "Make sure the env var parsing for maxRequests/windowMs handles non-numeric strings.",
      "Env values win over YAML when both are set."
    ]) {
      const decision = delegate(task);
      expect(decision?.category).not.toBe("secret_touching");
      expect(decision?.action ?? "allow").not.toBe("block");
    }
  });

  it("does not block a delegated grep whose pattern mentions shutdown/cleanup", () => {
    const decision = delegate("Run: grep -rn 'setInterval|shutdown|cleanup' src/");
    expect(decision?.category).not.toBe("destructive");
    expect(decision?.action ?? "allow").not.toBe("block");
  });

  it("still blocks a real host-shutdown command and a delegated env dump", () => {
    expect(bash("shutdown -h now")).toMatchObject({ category: "destructive", action: "block" });
    expect(delegate("Run: printenv | grep SECRET")).toMatchObject({ category: "secret_touching", action: "block" });
  });

  it("allows editor tool payloads that contain shell cleanup text", () => {
    const decision = evaluateToolPolicyInput({
      eventType: "tool_call",
      toolName: "write",
      payload: {
        toolName: "write",
        path: "Dockerfile",
        content: "FROM python:3.12-slim\nRUN apt-get update && rm -rf /var/lib/apt/lists/*\n"
      }
    });

    expect(decision).toMatchObject({
      action: "allow",
      category: "workspace_write",
      toolName: "write",
      command: null
    });
  });

  it("warns instead of blocking generated dependency cleanup inside a job worktree", () => {
    const command = [
      "cd /workspaces/github/example-org-example-app/worktrees/7b20efb4-8f6a-47f9-a5f3-f0c1dfddd319",
      "&& rm -rf node_modules",
      "&& npm install --legacy-peer-deps 2>&1 | tail -20"
    ].join(" ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "warn",
      category: "dependency_change",
      toolName: "bash",
      command
    });
  });

  it("allows regenerable-artifact cleanup outside the legacy worktree layout (chat-first workspaceRoot)", () => {
    const command = "cd /workspaces/github/your-org-your-service/source && rm -rf node_modules package-lock.json && npm install 2>&1";
    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: { toolName: "bash", input: { command } }
    });
    expect(decision).toMatchObject({ action: "warn", category: "dependency_change", toolName: "bash", command });
  });

  it("still blocks rm -rf of non-regenerable paths regardless of layout", () => {
    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: { toolName: "bash", input: { command: "cd /workspaces/github/your-org-your-service/source && rm -rf src" } }
    });
    expect(decision).toMatchObject({ action: "block", category: "destructive" });
  });

  it("sandboxed mode: destructive filesystem commands warn (run) instead of block", () => {
    process.env.AI_DEV_TEAM_TOOL_POLICY = "sandboxed";
    try {
      const decision = evaluateToolPolicyInput({
        eventType: "tool.start",
        toolName: "bash",
        payload: { toolName: "bash", input: { command: "cd /workspaces/github/your-org-your-service/source && rm -rf src && rm -f package.json.bak && git reset --hard" } }
      });
      expect(decision).toMatchObject({ action: "warn", category: "destructive" });
    } finally { delete process.env.AI_DEV_TEAM_TOOL_POLICY; }
  });

  it("sandboxed mode: database/host destructive commands are still blocked", () => {
    process.env.AI_DEV_TEAM_TOOL_POLICY = "sandboxed";
    try {
      const decision = evaluateToolPolicyInput({
        eventType: "tool.start",
        toolName: "bash",
        payload: { toolName: "bash", input: { command: "psql $DATABASE_URL -c 'drop database ai_dev_team'" } }
      });
      expect(decision).toMatchObject({ action: "block", category: "destructive" });
    } finally { delete process.env.AI_DEV_TEAM_TOOL_POLICY; }
  });

  it("warns instead of blocking dependency cleanup that refreshes npm lockfiles", () => {
    const command = [
      "cd /workspaces/github/example-org-example-app/worktrees/23c35a2b-ffc8-4f71-915e-b1f1f2c18372",
      "&& rm -rf node_modules package-lock.json",
      "&& npm install --prefer-online 2>&1 | tail -20"
    ].join(" ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "warn",
      category: "dependency_change",
      toolName: "bash",
      command
    });
  });

  it("warns instead of blocking git reset cleanup inside a generated GitHub worktree", () => {
    const command = [
      "cd /workspaces/github/example-org-example-app/worktrees/7b20efb4-8f6a-47f9-a5f3-f0c1dfddd319",
      "&& git reset --hard main",
      "&& git clean -fd"
    ].join(" ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "warn",
      category: "workspace_write",
      toolName: "bash",
      command
    });
  });

  it("warns instead of blocking git reset cleanup inside a generated subagent worktree", () => {
    const command = [
      "cd /workspaces/worktrees/7b20efb4-8f6a-47f9-a5f3-f0c1dfddd319/subagents/orchestrator-mimo-73fdd699",
      "&& git reset --hard main 2>&1",
      "&& git clean -fd 2>&1"
    ].join(" ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "warn",
      category: "workspace_write",
      toolName: "bash",
      command
    });
  });

  it("warns instead of blocking relative git reset cleanup when cwd is a generated subagent worktree", () => {
    const command = "git reset --hard main && git log --oneline -3";

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      workspacePath: "/workspaces/worktrees/7b20efb4-8f6a-47f9-a5f3-f0c1dfddd319/subagents/orchestrator-mimo-73fdd699",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "warn",
      category: "workspace_write",
      toolName: "bash",
      command
    });
  });

  it("still blocks git reset cleanup outside generated GitHub worktrees", () => {
    const command = "git reset --hard main && git clean -fd";

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "destructive",
      toolName: "bash"
    });
  });

  it("still blocks relative destructive cleanup with generated cwd when the target is not an allowed cache artifact", () => {
    const command = "git reset --hard main && rm -rf src";

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      workspacePath: "/workspaces/worktrees/7b20efb4-8f6a-47f9-a5f3-f0c1dfddd319/subagents/orchestrator-mimo-73fdd699",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "destructive",
      toolName: "bash"
    });
  });

  it("warns instead of blocking dependency package cache cleanup inside node_modules", () => {
    const command = [
      "cd /workspaces/github/example-org-example-app/worktrees/f05a3515-8b87-4dad-80e6-d16aace1d26c",
      "&& rm -rf node_modules/@tailwindcss",
      "&& npm install @tailwindcss/vite tailwindcss 2>&1 | tail -15"
    ].join(" ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "warn",
      category: "dependency_change",
      toolName: "bash",
      command
    });
  });

  it("blocks Git credential-helper token extraction", () => {
    const command = [
      "python3 - <<'PY'",
      "import subprocess",
      "cred = subprocess.run(['git', 'credential', 'fill'], stdout=subprocess.PIPE)",
      "fields = dict(line.split('=', 1) for line in cred.stdout.decode().splitlines() if '=' in line)",
      "token = fields['password']",
      "PY"
    ].join("\n");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "secret_touching",
      toolName: "bash",
      command
    });
  });

  it("blocks manually constructed token authorization headers", () => {
    const command = [
      "python3 - <<'PY'",
      "headers = {'Authorization': f'token {token}', 'User-Agent': 'ai-dev-team'}",
      "PY"
    ].join("\n");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "secret_touching",
      toolName: "bash",
      command
    });
  });

  it("blocks manual git push publishing", () => {
    const command = "git push origin dogfood/ai-dev-team-redesign";

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "release",
      toolName: "bash",
      command
    });
  });

  it("blocks manual GitHub PR publishing", () => {
    const command = "gh pr create --title 'Dogfood redesign' --body 'AI Dev Team'";

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "release",
      toolName: "bash",
      command
    });
  });

  it("warns for generated build artifact cleanup inside a job worktree", () => {
    const command = [
      "cd /workspaces/github/example-org-example-app/worktrees/7b20efb4-8f6a-47f9-a5f3-f0c1dfddd319",
      "&& rm -rf .next dist coverage"
    ].join(" ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "warn",
      category: "workspace_write",
      toolName: "bash",
      command
    });
  });

  it("still blocks deleting the current worktree", () => {
    const command = [
      "cd /workspaces/github/example-org-example-app/worktrees/7b20efb4-8f6a-47f9-a5f3-f0c1dfddd319",
      "&& rm -rf ."
    ].join(" ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "destructive",
      toolName: "bash"
    });
  });

  it("still blocks deleting source directories inside the worktree", () => {
    const command = [
      "cd /workspaces/github/example-org-example-app/worktrees/7b20efb4-8f6a-47f9-a5f3-f0c1dfddd319",
      "&& rm -rf src"
    ].join(" ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "destructive",
      toolName: "bash"
    });
  });

  it("still blocks deleting absolute workspace paths", () => {
    const command = [
      "cd /workspaces/github/example-org-example-app/worktrees/7b20efb4-8f6a-47f9-a5f3-f0c1dfddd319",
      "&& rm -rf /workspaces/github/example-org-example-app"
    ].join(" ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "destructive",
      toolName: "bash"
    });
  });

  it("allows filtered Playwright and browser runtime inventory", () => {
    const command = [
      "which chromium-browser chromium google-chrome chrome 2>/dev/null",
      "echo \"---\"",
      "ls /usr/bin/chrom* /usr/local/bin/chrom* 2>/dev/null",
      "echo \"---\"",
      "npx playwright --version 2>/dev/null",
      "echo \"---\"",
      "ls ~/.cache/ms-playwright/ 2>/dev/null || echo \"no playwright cache\"",
      "echo \"---\"",
      "printenv | grep -i PLAYWRIGHT 2>/dev/null || echo \"no PLAYWRIGHT env vars\""
    ].join("; ");

    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "allow",
      category: "read_only",
      toolName: "bash",
      command
    });
  });

  it("still blocks raw environment dumps", () => {
    const command = "printenv | sort";
    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "secret_touching",
      toolName: "bash",
      command
    });
  });

  it("still blocks secret-filtered environment probes", () => {
    const command = "printenv | grep -i TOKEN";
    const decision = evaluateToolPolicyInput({
      eventType: "tool.start",
      toolName: "bash",
      payload: {
        toolName: "bash",
        input: { command }
      }
    });

    expect(decision).toMatchObject({
      action: "block",
      category: "secret_touching",
      toolName: "bash",
      command
    });
  });
});
