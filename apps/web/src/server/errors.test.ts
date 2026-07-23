import type express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { webErrorHandler } from "./errors.js";

afterEach(() => vi.restoreAllMocks());

describe("webErrorHandler", () => {
  it("logs the underlying error but returns a generic 500 response", () => {
    const error = new Error("database password and private path must stay internal");
    const response = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis()
    } as unknown as express.Response;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    webErrorHandler(error, {} as express.Request, response, vi.fn());

    expect(log).toHaveBeenCalledWith(error);
    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith({ error: "internal_server_error" });
    expect(response.json).not.toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining("database password") }));
  });
});
