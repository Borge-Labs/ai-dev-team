import { createHmac, timingSafeEqual } from "node:crypto";
import type { GitHubConfig, GitHubRepository } from "@borge-labs/ai-dev-team-core";

export interface GitHubCommand {
  prompt: string;
  repository: Omit<GitHubRepository, "createdAt" | "updatedAt">;
  installationId: number;
  issueNumber?: number;
  pullRequestNumber?: number;
  commentId?: number;
  sender?: string;
}

export function resolveGithubWebhookSecret(
  config: Pick<GitHubConfig, "enabled" | "webhookSecretEnv">,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (!config.enabled) return undefined;
  const envName = config.webhookSecretEnv?.trim();
  if (!envName) {
    throw new Error("github.webhookSecretEnv is required when GitHub integration is enabled");
  }
  const secret = env[envName]?.trim();
  if (!secret) {
    throw new Error(`${envName} is required when GitHub integration is enabled`);
  }
  return secret;
}

export function isValidGithubSignature(rawBody: Buffer | undefined, signature: string, secret: string): boolean {
  if (!rawBody || !signature.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function githubCommandFromWebhook(payload: Record<string, unknown>, commandPrefix: string): GitHubCommand | null {
  const body = nestedString(payload, ["comment", "body"]) ?? nestedString(payload, ["review", "body"]) ?? "";
  if (!body.trim().startsWith(commandPrefix)) return null;
  const prompt = body.trim().slice(commandPrefix.length).trim();
  if (!prompt) return null;
  const repo = repositoryFromPayload(payload);
  const installationId = nestedNumber(payload, ["installation", "id"]);
  if (!repo || !installationId) return null;
  return {
    prompt,
    repository: repo,
    installationId,
    issueNumber: nestedNumber(payload, ["issue", "number"]) ?? undefined,
    pullRequestNumber: nestedNumber(payload, ["pull_request", "number"]) ?? undefined,
    commentId: nestedNumber(payload, ["comment", "id"]) ?? undefined,
    sender: nestedString(payload, ["sender", "login"]) ?? undefined
  };
}

export function repositoryFromPayload(payload: Record<string, unknown>): Omit<GitHubRepository, "createdAt" | "updatedAt"> | null {
  const fullName = nestedString(payload, ["repository", "full_name"]);
  const repositoryId = nestedNumber(payload, ["repository", "id"]);
  const installationId = nestedNumber(payload, ["installation", "id"]);
  if (!fullName || !repositoryId || !installationId) return null;
  return {
    repositoryId,
    installationId,
    fullName,
    private: Boolean(nestedValue(payload, ["repository", "private"])),
    defaultBranch: nestedString(payload, ["repository", "default_branch"]),
    cloneUrl: nestedString(payload, ["repository", "clone_url"]) ?? `https://github.com/${fullName}.git`,
    htmlUrl: nestedString(payload, ["repository", "html_url"])
  };
}

export function installationFromPayload(payload: Record<string, unknown>) {
  const installationId = nestedNumber(payload, ["installation", "id"]);
  const accountLogin = nestedString(payload, ["installation", "account", "login"]) ?? nestedString(payload, ["organization", "login"]) ?? nestedString(payload, ["sender", "login"]);
  if (!installationId || !accountLogin) return null;
  return {
    installationId,
    accountLogin,
    accountType: nestedString(payload, ["installation", "account", "type"]) ?? "Organization",
    appSlug: nestedString(payload, ["installation", "app_slug"])
  };
}

export function githubTitle(command: GitHubCommand, eventName: string): string {
  const issue = command.issueNumber ?? command.pullRequestNumber;
  return [command.repository.fullName, issue ? `#${issue}` : eventName].filter(Boolean).join(" ");
}

function nestedString(value: Record<string, unknown>, path: string[]): string | null {
  const found = nestedValue(value, path);
  return typeof found === "string" && found.trim() ? found : null;
}

function nestedNumber(value: Record<string, unknown>, path: string[]): number | null {
  const found = nestedValue(value, path);
  return typeof found === "number" && Number.isFinite(found) ? found : null;
}

function nestedValue(value: Record<string, unknown>, path: string[]): unknown {
  let current: unknown = value;
  for (const part of path) {
    if (!current || typeof current !== "object") return null;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}
