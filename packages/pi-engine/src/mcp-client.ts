import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerConfig } from "@borge-labs/ai-dev-team-core";

interface JsonRpcResponse {
  id?: number | string;
  result?: unknown;
  error?: { message?: string };
}

const httpSessions = new Map<string, string>();

export async function callMcpTool(server: McpServerConfig, toolName: string, args: unknown): Promise<unknown> {
  return sendMcpRequest(server, "tools/call", { name: toolName, arguments: normalizeMcpToolArguments(args) });
}

export async function listMcpTools(server: McpServerConfig): Promise<unknown> {
  return sendMcpRequest(server, "tools/list");
}

async function sendMcpRequest(server: McpServerConfig, method: string, params?: unknown): Promise<unknown> {
  if (server.url) return sendHttpMcpRequest(server, method, params);
  if (server.command) return sendStdioMcpRequest(server, method, params);
  throw new Error(`MCP server ${server.id} has neither url nor command configured`);
}

async function sendStdioMcpRequest(server: McpServerConfig, method: string, params?: unknown): Promise<unknown> {
  const command = server.command;
  if (!command) throw new Error(`MCP server ${server.id} has no command configured`);
  return new Promise((resolve, reject) => {
    const child = spawn(command, server.args, {
      env: { ...process.env, ...resolveServerEnv(server.env) },
      stdio: ["pipe", "pipe", "pipe"]
    }) as ChildProcessWithoutNullStreams;
    let nextId = 1;
    let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr = "";
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`MCP server timed out: ${server.id}`));
    }, server.timeoutSeconds * 1000);

    const request = (method: string, params: unknown) => {
      const id = nextId++;
      writeMessage(child.stdin, { jsonrpc: "2.0", id, method, params });
      return new Promise<unknown>((requestResolve, requestReject) => {
        pending.set(id, { resolve: requestResolve, reject: requestReject });
      });
    };

    child.stdout.on("data", (chunk) => {
      stdout = Buffer.concat([stdout, Buffer.from(chunk)]);
      const parsed = parseMessages(stdout);
      stdout = parsed.remaining;
      for (const message of parsed.messages) {
        if (typeof message.id !== "number") continue;
        const waiter = pending.get(message.id);
        if (!waiter) continue;
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message ?? "MCP request failed"));
        else waiter.resolve(message.result);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });

    void (async () => {
      try {
        await request("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "ai-dev-team", version: "0.1.0" }
        });
        writeMessage(child.stdin, { jsonrpc: "2.0", method: "notifications/initialized", params: {} });
        const result = await request(method, params);
        clearTimeout(timer);
        child.kill("SIGTERM");
        resolve(result);
      } catch (error) {
        clearTimeout(timer);
        child.kill("SIGTERM");
        reject(new Error(`${error instanceof Error ? error.message : String(error)}${stderr ? `\n${stderr.slice(-2000)}` : ""}`));
      }
    })();
  });
}

async function sendHttpMcpRequest(server: McpServerConfig, method: string, params?: unknown): Promise<unknown> {
  if (!server.url) throw new Error(`MCP server ${server.id} has no url configured`);
  const headers = await initializeHttpMcpSession(server);
  try {
    const response = await httpJsonRpc(server, { jsonrpc: "2.0", id: 1, method, params }, headers);
    if (response.error && headers["mcp-session-id"] && isStaleSessionError(response.error)) {
      httpSessions.delete(server.url);
      return sendHttpMcpRequestWithFreshSession(server, method, params);
    }
    if (response.error) throw new Error(response.error.message ?? "MCP request failed");
    return response.result ?? response;
  } catch (error) {
    if (headers["mcp-session-id"] && isStaleSessionError(error instanceof Error ? error.message : String(error))) {
      httpSessions.delete(server.url);
      return sendHttpMcpRequestWithFreshSession(server, method, params);
    }
    throw error;
  }
}

async function sendHttpMcpRequestWithFreshSession(server: McpServerConfig, method: string, params?: unknown): Promise<unknown> {
  const headers = await initializeHttpMcpSession(server, true);
  const response = await httpJsonRpc(server, { jsonrpc: "2.0", id: 1, method, params }, headers);
  if (response.error) throw new Error(response.error.message ?? "MCP request failed");
  return response.result ?? response;
}

async function initializeHttpMcpSession(server: McpServerConfig, force = false): Promise<Record<string, string>> {
  if (!server.url) return {};
  if (!force) {
    const cachedSessionId = httpSessions.get(server.url);
    if (cachedSessionId) return { "mcp-session-id": cachedSessionId };
  }
  try {
    const initialized = await httpJsonRpc(server, {
      jsonrpc: "2.0",
      id: "initialize",
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "ai-dev-team", version: "0.1.0" }
      }
    });
    const sessionId = initialized.headers.get("mcp-session-id");
    if (!sessionId) return {};
    const sessionHeaders = { "mcp-session-id": sessionId };
    await httpJsonRpc(server, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionHeaders, false);
    httpSessions.set(server.url, sessionId);
    return sessionHeaders;
  } catch {
    return {};
  }
}

async function httpJsonRpc(
  server: McpServerConfig,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
  parseBody = true
): Promise<JsonRpcResponse & { headers: Headers }> {
  if (!server.url) throw new Error(`MCP server ${server.id} has no url configured`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), server.timeoutSeconds * 1000);
  try {
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...extraHeaders
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`MCP HTTP ${response.status}: ${raw.slice(0, 2000)}`);
    }
    return { ...(parseBody ? parseMcpBody(raw) : {}), headers: response.headers };
  } finally {
    clearTimeout(timer);
  }
}

function parseMcpBody(raw: string): JsonRpcResponse {
  if (!raw.trim()) return {};
  if (raw.startsWith("event:") || raw.includes("\ndata:")) {
    for (const block of raw.split(/\n\n+/)) {
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.replace(/^data:\s?/, ""))
        .join("\n")
        .trim();
      if (!data || data === "[DONE]") continue;
      return JSON.parse(data) as JsonRpcResponse;
    }
    return {};
  }
  return JSON.parse(raw) as JsonRpcResponse;
}

function normalizeMcpToolArguments(args: unknown): Record<string, unknown> {
  if (!args) return {};
  if (isRecord(args)) return args;
  if (typeof args !== "string") return {};

  const trimmed = args.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isStaleSessionError(value: unknown): boolean {
  const message = typeof value === "object" && value && "message" in value
    ? String((value as { message?: unknown }).message ?? "")
    : String(value);
  const normalized = message.toLowerCase();
  return normalized.includes("session") || normalized.includes("initialized");
}

function writeMessage(stdin: NodeJS.WritableStream, message: unknown): void {
  const body = JSON.stringify(message);
  stdin.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
}

function parseMessages(buffer: Buffer<ArrayBufferLike>): { messages: JsonRpcResponse[]; remaining: Buffer<ArrayBufferLike> } {
  const messages: JsonRpcResponse[] = [];
  let remaining = buffer;
  while (true) {
    const headerEnd = remaining.indexOf("\r\n\r\n");
    if (headerEnd === -1) break;
    const header = remaining.slice(0, headerEnd).toString("utf8");
    const match = header.match(/content-length:\s*(\d+)/i);
    if (!match) break;
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + length;
    if (remaining.length < bodyEnd) break;
    const body = remaining.slice(bodyStart, bodyEnd).toString("utf8");
    messages.push(JSON.parse(body) as JsonRpcResponse);
    remaining = remaining.slice(bodyEnd);
  }
  return { messages, remaining };
}

function resolveServerEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => {
      const envName = value.match(/^\$\{?([A-Z0-9_]+)\}?$/i)?.[1];
      return [key, envName ? process.env[envName] ?? "" : value];
    })
  );
}
