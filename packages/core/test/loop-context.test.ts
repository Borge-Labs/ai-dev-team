import { describe, expect, it } from "vitest";
import { NoopContextProvider, contextProviderFromConfig } from "../src/index.js";

describe("loop context provider", () => {
  it("uses a no-op provider without requiring MFS", async () => {
    const provider = contextProviderFromConfig("builtin");

    expect(provider).toBeInstanceOf(NoopContextProvider);
    expect(await provider.search("auth", { repo: "Borge-Labs/demo" })).toEqual([]);
    expect(await provider.read("repo://Borge-Labs/demo/AGENTS.md")).toEqual({
      uri: "repo://Borge-Labs/demo/AGENTS.md",
      content: ""
    });
  });
});
