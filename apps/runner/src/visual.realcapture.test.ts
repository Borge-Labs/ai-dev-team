import { createServer, type Server } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureScreenshots, type VisualCapture } from "./visual.js";

// Real-browser test: proves the end-to-end capture path actually launches Chromium and writes a
// PNG, rather than only its mocked unit behaviour. It auto-skips where Playwright's Chromium is not
// installed (keeps hermetic CI green); it runs in the runner image and on any dev box that has the
// browser, which is exactly where "does the visual stage really work?" must be answered.
async function chromiumLaunchable(): Promise<boolean> {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true });
    await browser.close();
    return true;
  } catch {
    return false;
  }
}

const REAL_CHROMIUM = await chromiumLaunchable();

function serve(html: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolveServer) => {
    const server: Server = createServer((request, response) => {
      if (request.url === "/favicon.ico") {
        response.writeHead(204).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(html);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolveServer({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done()))
      });
    });
  });
}

const VIEWPORTS = [
  { id: "mobile", label: "Mobile", width: 390, height: 844 },
  { id: "desktop", label: "Desktop", width: 1280, height: 800 }
];
const CAPTURES: VisualCapture[] = VIEWPORTS.map((viewport) => ({ route: "/", viewport }));

describe.runIf(REAL_CHROMIUM)("captureScreenshots against a real served page (real Chromium)", () => {
  it("writes a non-empty PNG per viewport and reports no console errors for a clean page", async () => {
    const site = await serve("<!doctype html><html><head><title>Clean</title></head><body><h1>Clean page</h1></body></html>");
    const artifactsRoot = await mkdtemp(join(tmpdir(), "visual-real-clean-"));
    try {
      const artifacts = await captureScreenshots(site.baseUrl, CAPTURES, artifactsRoot, "job-clean", { captureTimeoutMs: 15_000 });
      expect(artifacts).toHaveLength(2);
      for (const artifact of artifacts) {
        expect(artifact.error).toBeUndefined();
        expect(artifact.consoleErrors ?? []).toEqual([]);
        expect(artifact.bytes).toBeGreaterThan(0);
        const onDisk = await readFile(artifact.path);
        expect(onDisk.length).toBe(artifact.bytes);
        // PNG magic number - confirms a real image was written, not an empty/garbage file.
        expect(onDisk.subarray(0, 4).toString("hex")).toBe("89504e47");
      }
    } finally {
      await site.close();
    }
  }, 60_000);

  it("records console errors and uncaught page exceptions for a broken page", async () => {
    // A page that looks fine to the eye but logs a console error and throws an uncaught exception - // exactly the "renders but broken" case a screenshot alone would pass. Both are emitted
    // synchronously during load so they are captured deterministically regardless of screenshot timing.
    const site = await serve("<!doctype html><html><body><h1>Looks fine</h1><script>console.error('boom-console'); throw new Error('boom-pageerror');</script></body></html>");
    const artifactsRoot = await mkdtemp(join(tmpdir(), "visual-real-broken-"));
    try {
      const [artifact] = await captureScreenshots(site.baseUrl, [CAPTURES[0]], artifactsRoot, "job-broken", { captureTimeoutMs: 15_000 });
      const joined = (artifact.consoleErrors ?? []).join("\n");
      expect(joined).toContain("boom-console");
      expect(joined).toContain("boom-pageerror");
    } finally {
      await site.close();
    }
  }, 60_000);
});
