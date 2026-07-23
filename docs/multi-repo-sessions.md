# Multi-Repo Sessions

AI Dev Team currently stores one `workspaceId` per job. That keeps the runner,
diff capture, verification, and GitHub pull request publisher simple, but it
also makes the product too repo-constrained for real product work.

## Current Behavior

- The normal web composer shows a workspace picker before a session is created.
  With one configured workspace it preselects that workspace; with several, it
  defaults to the mounted workspace root.
- `POST /api/jobs` honors that explicit `workspaceId` (or uses the root when it
  is omitted). It does not infer a different repository from the prompt, and the
  selected workspace remains authoritative if Chat escalates into a build. A
  root-scoped escalation stays in the mounted root and requires manual review
  and publication; model output cannot rebind it to managed PR publication.
- The authenticated AI Team integration endpoint, `POST /internal/jobs`, is the
  current multi-repo entry point. It accepts explicit repository/workspace lists;
  if none are supplied it can infer strong prompt matches or return
  `workspace_clarification_required` with suggestions to its caller.
- When the internal endpoint selects several repositories, it creates a
  multi-repo job. The runner prepares a parent coordination workspace with one
  child worktree per selected repository.
- Multi-repo jobs capture diffs per child repo and publish one pull request per
  changed GitHub App repository.
- Configured local/Gitea mirror workspaces can participate as child workspaces,
  but the product does not yet have a generic Gitea PR publisher.

## Target Web Behavior

The desired unified web experience uses the existing parent-session/repo-set
execution model:

1. Start with no repo bound.
2. Infer candidate repositories from the prompt, GitHub App registry, configured
   Gitea mirrors, and local workspace registry.
3. If uncertain, ask the user to choose one or more repos, with proposed answers
   and a typed fallback.
4. Prepare a separate worktree/cache per selected repo.
5. Give the agent a parent workspace that lists repo paths and instructions for
   cross-repo coordination.
6. Capture diffs per repo.
7. Run verification per repo, plus optional cross-repo commands.
8. Publish one pull request per changed repo, linking them together in the parent
   session timeline.

The important invariant is that multi-repo publication must be per-repo. A
single job-level diff is not enough once files may change across multiple Git
repositories.

## Remaining Work

- Add a first-class `job_repositories` table instead of storing the selected repo
  set in `job.multi_repo` events.
- Add Gitea repository registry support beside the GitHub App registry.
- Add a Gitea pull request publisher.
- Build a richer web repo picker that supports multi-select suggestions and an
  explicit typed fallback, then connect it to the existing internal multi-repo
  selection path.
- Make context search and pinned memory aggregate across selected child repos
  instead of indexing the parent coordination workspace as one synthetic scope.
