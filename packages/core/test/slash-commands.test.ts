import { describe, expect, it } from "vitest";
import { expandSlashCommand } from "../src/slash-commands.js";

describe("expandSlashCommand", () => {
  it("expands configured commands with arguments", () => {
    expect(expandSlashCommand("/fix-ci failing test", [
      { name: "fix-ci", prompt: "Fix CI:\n{{args}}" }
    ])).toEqual({
      prompt: "Fix CI:\nfailing test",
      commandName: "fix-ci",
      argumentsText: "failing test"
    });
  });

  it("leaves unknown commands unchanged", () => {
    expect(expandSlashCommand("/unknown test", [])).toEqual({
      prompt: "/unknown test",
      commandName: null,
      argumentsText: ""
    });
  });
});
