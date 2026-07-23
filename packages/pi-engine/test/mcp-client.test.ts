import { afterEach, describe, expect, it, vi } from "vitest";
import { callMcpTool, listMcpTools } from "../src/mcp-client.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP HTTP client", () => {
  it("lists and calls tools over streamable HTTP", async () => {
    const sessionId = "session-1";
    const calls: Array<{ headers: Record<string, string>; method?: string; params?: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const headers = normalizeHeaders(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      calls.push({ headers, method: body.method, params: body.params });

      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05" } }), {
          status: 200,
          headers: { "mcp-session-id": sessionId }
        });
      }
      if (body.method === "notifications/initialized") {
        expect(headers["mcp-session-id"]).toBe(sessionId);
        return new Response("", { status: 202 });
      }
      expect(headers["mcp-session-id"]).toBe(sessionId);
      if (body.method === "tools/list") {
        return new Response(`event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: [{ name: "search", description: "Search the web" }] }
        })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (body.method === "tools/call") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `searched ${JSON.stringify(body.params)}` }] }
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { message: "unknown method" } }), { status: 400 });
    });
    const mcpServer = {
      id: "web_research",
      url: "http://web-research-mcp.test/mcp",
      args: [],
      env: {},
      timeoutSeconds: 3
    };

    await expect(listMcpTools(mcpServer)).resolves.toEqual({ tools: [{ name: "search", description: "Search the web" }] });
    await expect(callMcpTool(mcpServer, "search", { query: "ai-dev-team" })).resolves.toEqual({
      content: [{ type: "text", text: 'searched {"name":"search","arguments":{"query":"ai-dev-team"}}' }]
    });
    await expect(callMcpTool(mcpServer, "fetch_web_page", "{\"url\":\"https://example.com\",\"max_chars\":3000}")).resolves.toEqual({
      content: [{ type: "text", text: 'searched {"name":"fetch_web_page","arguments":{"url":"https://example.com","max_chars":3000}}' }]
    });
    expect(calls.map((call) => call.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call", "tools/call"]);
  });
});

function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (!headers) return normalized;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      normalized[key.toLowerCase()] = value;
    });
    return normalized;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      normalized[key.toLowerCase()] = value;
    }
    return normalized;
  }
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}
