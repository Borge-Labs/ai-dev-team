import { describe, expect, it } from "vitest";
import { stableWorkspacePathName } from "../src/path-names.js";

describe("stableWorkspacePathName", () => {
  it("keeps repository names with colliding readable slugs distinct", () => {
    const first = stableWorkspacePathName("foo/bar-baz");
    const second = stableWorkspacePathName("foo-bar/baz");

    expect(first).not.toBe(second);
    expect(first).toMatch(/^foo-bar-baz-[0-9a-f]{32}$/);
    expect(second).toMatch(/^foo-bar-baz-[0-9a-f]{32}$/);
  });

  it("is deterministic, bounded, and path-separator free", () => {
    const source = `owner/${"very-long-repository-name-".repeat(8)}`;
    const result = stableWorkspacePathName(source);

    expect(result).toBe(stableWorkspacePathName(source));
    expect(result.length).toBeLessThanOrEqual(80);
    expect(result).toMatch(/^[A-Za-z0-9_.-]+$/);
    expect(result).not.toContain("/");
    expect(result).not.toContain("\\");
  });
});
