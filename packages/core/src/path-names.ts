import { createHash } from "node:crypto";

/**
 * Build a readable, filesystem-safe name without treating the readable slug as
 * an identity. Distinct repository names such as `foo/bar-baz` and
 * `foo-bar/baz` sanitize to the same slug, so a digest of the exact source name
 * is always part of the key.
 */
export function stableWorkspacePathName(value: string): string {
  const source = value.trim();
  const slug = source
    .replace(/[^a-zA-Z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 47) || "repo";
  const digest = createHash("sha256").update(source).digest("hex").slice(0, 32);
  return `${slug}-${digest}`;
}
