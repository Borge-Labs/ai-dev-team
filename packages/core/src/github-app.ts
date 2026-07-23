import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { GitHubConfig } from "./types.js";

export interface GitHubAppAuth {
  appId: string;
  privateKey: string;
  apiBaseUrl: string;
}

export interface GitHubInstallationToken {
  token: string;
  expiresAt: string;
}

export interface GitHubAppInstallationRecord {
  installationId: number;
  accountLogin: string;
  accountType: string;
  appSlug: string | null;
}

export interface GitHubAppRepositoryRecord {
  repositoryId: number;
  fullName: string;
  private: boolean;
  defaultBranch: string | null;
  cloneUrl: string;
  htmlUrl: string | null;
}

export async function githubAppAuthFromConfig(config: GitHubConfig): Promise<GitHubAppAuth | null> {
  const appId = envValue(config.appIdEnv);
  const privateKey = envValue(config.privateKeyEnv) ?? await privateKeyFromFileEnv(config.privateKeyFileEnv);
  if (!appId || !privateKey) return null;
  return { appId, privateKey: privateKey.replace(/\\n/g, "\n"), apiBaseUrl: config.apiBaseUrl };
}

export function createGitHubAppJwt(auth: GitHubAppAuth, now = Math.floor(Date.now() / 1000)): string {
  const header = base64UrlJson({ alg: "RS256", typ: "JWT" });
  const payload = base64UrlJson({
    iat: now - 60,
    exp: now + 540,
    iss: auth.appId
  });
  const data = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(data).sign(auth.privateKey);
  return `${data}.${base64Url(signature)}`;
}

export async function createInstallationToken(auth: GitHubAppAuth, installationId: number): Promise<GitHubInstallationToken> {
  const response = await fetch(`${auth.apiBaseUrl}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${createGitHubAppJwt(auth)}`,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  if (!response.ok) {
    throw new Error(`GitHub installation token failed: ${response.status} ${await response.text()}`);
  }
  const payload = await response.json() as Record<string, unknown>;
  return {
    token: String(payload.token ?? ""),
    expiresAt: String(payload.expires_at ?? "")
  };
}

export async function githubApi<T>(auth: GitHubAppAuth, installationId: number, path: string, options: RequestInit = {}): Promise<T> {
  const installation = await createInstallationToken(auth, installationId);
  const response = await fetch(`${auth.apiBaseUrl}${path}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${installation.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {})
    }
  });
  if (!response.ok) {
    throw new Error(`GitHub API failed: ${response.status} ${await response.text()}`);
  }
  return response.status === 204 ? undefined as T : await response.json() as T;
}

export async function githubAppApi<T>(auth: GitHubAppAuth, path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`${auth.apiBaseUrl}${path}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${createGitHubAppJwt(auth)}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {})
    }
  });
  if (!response.ok) {
    throw new Error(`GitHub App API failed: ${response.status} ${await response.text()}`);
  }
  return response.status === 204 ? undefined as T : await response.json() as T;
}

export async function listGitHubAppInstallations(auth: GitHubAppAuth): Promise<GitHubAppInstallationRecord[]> {
  const payloads = await githubAppApiPages<Record<string, unknown>>(auth, "/app/installations");
  return payloads.map((payload) => {
    const account = objectField(payload, "account");
    return {
      installationId: numberField(payload, "id"),
      accountLogin: stringField(account, "login") ?? `installation-${numberField(payload, "id")}`,
      accountType: stringField(account, "type") ?? "Organization",
      appSlug: stringField(payload, "app_slug")
    };
  }).filter((installation) => installation.installationId > 0);
}

export async function listGitHubInstallationRepositories(auth: GitHubAppAuth, installationId: number): Promise<GitHubAppRepositoryRecord[]> {
  const payloads = await githubInstallationApiPages<Record<string, unknown>>(auth, installationId, "/installation/repositories", "repositories");
  return payloads.map((payload) => {
    const fullName = stringField(payload, "full_name") ?? "";
    return {
      repositoryId: numberField(payload, "id"),
      fullName,
      private: Boolean(payload.private),
      defaultBranch: stringField(payload, "default_branch"),
      cloneUrl: stringField(payload, "clone_url") ?? `https://github.com/${fullName}.git`,
      htmlUrl: stringField(payload, "html_url")
    };
  }).filter((repository) => repository.repositoryId > 0 && Boolean(repository.fullName));
}

async function githubAppApiPages<T>(auth: GitHubAppAuth, path: string): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const payload = await githubAppApi<T[]>(auth, pagePath(path, page));
    const pageItems = Array.isArray(payload) ? payload : [];
    items.push(...pageItems);
    if (pageItems.length < 100) break;
  }
  return items;
}

async function githubInstallationApiPages<T>(auth: GitHubAppAuth, installationId: number, path: string, key: string): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const payload = await githubApi<Record<string, unknown>>(auth, installationId, pagePath(path, page));
    const pageItems = Array.isArray(payload[key]) ? payload[key] as T[] : [];
    items.push(...pageItems);
    if (pageItems.length < 100) break;
  }
  return items;
}

function pagePath(path: string, page: number): string {
  return `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`;
}

function envValue(name: string | undefined): string | null {
  if (!name) return null;
  const value = process.env[name];
  return value?.trim() ? value : null;
}

async function privateKeyFromFileEnv(name: string | undefined): Promise<string | null> {
  const path = envValue(name);
  if (!path) return null;
  return readFile(path, "utf8");
}

function base64UrlJson(value: unknown): string {
  return base64Url(Buffer.from(JSON.stringify(value), "utf8"));
}

function base64Url(value: Buffer): string {
  return value.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function objectField(value: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const found = value[key];
  return found && typeof found === "object" && !Array.isArray(found) ? found as Record<string, unknown> : null;
}

function stringField(value: Record<string, unknown> | null, key: string): string | null {
  const found = value?.[key];
  return typeof found === "string" && found.trim() ? found : null;
}

function numberField(value: Record<string, unknown>, key: string): number {
  const found = value[key];
  if (typeof found === "number" && Number.isFinite(found)) return found;
  if (typeof found === "string") {
    const parsed = Number(found);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}
