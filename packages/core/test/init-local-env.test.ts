import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

describe("init-local-env.sh", () => {
  it("repairs blank and documented-placeholder credentials without replacing real settings", async () => {
    const root = await initializerFixture(`
ADMIN_PASSWORD=change-me
SESSION_SECRET=
POSTGRES_PASSWORD=replace-me
AI_DEV_TEAM_INTERNAL_TOKEN=your-token
AI_DEV_TEAM_UID=
AI_DEV_TEAM_GID=
PRESERVE_ME=real-value
`);

    const { stdout } = await execFileAsync(join(root, "scripts", "init-local-env.sh"), [], { cwd: root });
    const env = parseEnv(await readFile(join(root, ".env"), "utf8"));

    expect(stdout).toContain("generated missing or placeholder values");
    expect(env.ADMIN_PASSWORD).toMatch(/^[a-f0-9]{32}$/);
    expect(env.SESSION_SECRET).toMatch(/^[a-f0-9]{64}$/);
    expect(env.POSTGRES_PASSWORD).toMatch(/^[a-f0-9]{48}$/);
    expect(env.AI_DEV_TEAM_INTERNAL_TOKEN).toMatch(/^[a-f0-9]{64}$/);
    expect(env.PRESERVE_ME).toBe("real-value");
    expect(Number(env.AI_DEV_TEAM_UID)).toBeGreaterThan(0);
    expect(Number(env.AI_DEV_TEAM_GID)).toBeGreaterThan(0);
  });

  it("preserves valid credentials and fails early for a short custom admin password", async () => {
    const validAdmin = "existing-admin-password";
    const validSession = "s".repeat(32);
    const root = await initializerFixture(`
ADMIN_PASSWORD=${validAdmin}
SESSION_SECRET=${validSession}
POSTGRES_PASSWORD=existing-database-password
AI_DEV_TEAM_INTERNAL_TOKEN=existing-internal-token
`);
    await execFileAsync(join(root, "scripts", "init-local-env.sh"), [], { cwd: root });
    let env = parseEnv(await readFile(join(root, ".env"), "utf8"));
    expect(env.ADMIN_PASSWORD).toBe(validAdmin);
    expect(env.SESSION_SECRET).toBe(validSession);

    env.ADMIN_PASSWORD = "too-short";
    await writeFile(join(root, ".env"), Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n") + "\n");
    await expect(execFileAsync(join(root, "scripts", "init-local-env.sh"), [], { cwd: root })).rejects.toMatchObject({
      stderr: expect.stringContaining("ADMIN_PASSWORD in .env must be at least 12 characters")
    });
  });
});

async function initializerFixture(env: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ai-dev-team-init-"));
  await mkdir(join(root, "scripts"));
  await copyFile("scripts/init-local-env.sh", join(root, "scripts", "init-local-env.sh"));
  await chmod(join(root, "scripts", "init-local-env.sh"), 0o755);
  await copyFile(".env.example", join(root, ".env.example"));
  await writeFile(join(root, ".env"), env.trimStart());
  return root;
}

function parseEnv(source: string): Record<string, string> {
  return Object.fromEntries(source
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("#") && line.includes("="))
    .map((line) => {
      const index = line.indexOf("=");
      return [line.slice(0, index), line.slice(index + 1)];
    }));
}
