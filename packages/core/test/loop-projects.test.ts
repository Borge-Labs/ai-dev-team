import { describe, expect, it } from "vitest";
import { InMemoryLoopProjectGateway, discoverLoopProjectFields, syncLoopProjectStatus } from "../src/index.js";

describe("loop project status helpers", () => {
  it("reports missing configured fields without failing discovery", async () => {
    const gateway = new InMemoryLoopProjectGateway({ Status: "status-field", Repo: "repo-field" });

    const discovery = await discoverLoopProjectFields(gateway, ["Status", "Repo", "Executor"]);

    expect(discovery.statusFieldId).toBe("status-field");
    expect(discovery.missingFields).toEqual(["Executor"]);
  });

  it("is safe to retry status updates", async () => {
    const gateway = new InMemoryLoopProjectGateway();

    const first = await syncLoopProjectStatus(gateway, "item-1", "Claimed by Agent");
    const second = await syncLoopProjectStatus(gateway, "item-1", "Claimed by Agent");

    expect(first.updated).toBe(true);
    expect(second.updated).toBe(true);
    expect(gateway.updates).toEqual([
      { itemId: "item-1", status: "Claimed by Agent" },
      { itemId: "item-1", status: "Claimed by Agent" }
    ]);
  });

  it("skips status updates when the project item is missing", async () => {
    const result = await syncLoopProjectStatus(new InMemoryLoopProjectGateway(), null, "Blocked");

    expect(result).toEqual({ attempted: false, updated: false, status: "Blocked", reason: "missing_project_item" });
  });
});
