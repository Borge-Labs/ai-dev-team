import { describe, it, expect } from "vitest";
import { buildVerifyJobManifest, workspaceSubPath, k8sVerifyConfigFromEnv, INFRA_SENTINEL, type K8sVerifyConfig } from "./k8s-verify.js";

const config: K8sVerifyConfig = {
  enabled: true,
  namespace: "agent-tests",
  pvcClaim: "ai-dev-team-workspaces",
  workspaceRoot: "/workspaces",
  image: "registry.example.com/ai-dev-team/runner:test",
  node: "node-1"
};

describe("k8s verify manifest", () => {
  it("isolates the verify pod from runner secrets", () => {
    const m = buildVerifyJobManifest(config, { name: "adt-verify-x", setup: "pip install -r requirements.txt", command: "pytest -q", subPath: "fix-ws", timeoutSeconds: 300 }) as any;
    const pod = m.spec.template.spec;
    // No API token, no inherited secret env - only CI-style vars.
    expect(pod.automountServiceAccountToken).toBe(false);
    const envNames = pod.containers[0].env.map((e: any) => e.name);
    expect(envNames).toEqual(expect.arrayContaining(["CI"]));
    expect(envNames.some((n: string) => /SECRET|TOKEN|KEY|PASSWORD|DATABASE/i.test(n))).toBe(false);
    // Workspace mounted READ-ONLY, scoped to just this workspace via subPath.
    const mount = pod.containers[0].volumeMounts[0];
    expect(mount.readOnly).toBe(true);
    expect(mount.subPath).toBe("fix-ws");
    expect(pod.volumes[0].persistentVolumeClaim).toEqual({ claimName: "ai-dev-team-workspaces", readOnly: true });
    // Co-located with the runner node (RWO PVC) and bounded.
    expect(pod.nodeName).toBe("node-1");
    expect(m.spec.activeDeadlineSeconds).toBe(300);
    expect(m.spec.backoffLimit).toBe(0);
    expect(m.spec.ttlSecondsAfterFinished).toBeGreaterThan(0);
  });

  it("guards copy+setup with the infra sentinel so a failed install is not a red test", () => {
    const m = buildVerifyJobManifest(config, { name: "n", setup: "pip install foo", command: "pytest", subPath: "w", timeoutSeconds: 60 }) as any;
    // bash -c, NOT -lc: a login shell resets PATH and drops the image venv (/opt/venv/bin) so `pip` vanishes.
    expect(m.spec.template.spec.containers[0].command.slice(0, 2)).toEqual(["bash", "-c"]);
    const script = m.spec.template.spec.containers[0].command[2];
    expect(script).toContain(`${INFRA_SENTINEL} setup failed`);
    expect(script).toContain(`${INFRA_SENTINEL} copy failed`);
    expect(script).toContain("cp -a /work/. /tmp/ws");
    // the real test command is NOT behind the sentinel guard (its exit IS the verdict)
    expect(script).toMatch(/\(\s*pytest\s*\)\s*$/);
  });

  it("derives the PVC subPath from the workspace path and rejects escapes", () => {
    expect(workspaceSubPath(config, "/workspaces/fix-ws")).toBe("fix-ws");
    expect(workspaceSubPath(config, "/workspaces/worktrees/x")).toBe("worktrees/x");
    expect(workspaceSubPath(config, "/etc/passwd")).toBeNull();
    expect(workspaceSubPath(config, "/workspaces")).toBeNull();
  });

  it("reads config from env and stays disabled unless explicitly turned on", () => {
    expect(k8sVerifyConfigFromEnv({})).toBeNull();
    expect(k8sVerifyConfigFromEnv({ AI_DEV_TEAM_K8S_VERIFY: "1" })).toBeNull(); // missing pvc/image/ns
    const cfg = k8sVerifyConfigFromEnv({
      AI_DEV_TEAM_K8S_VERIFY: "1",
      AI_DEV_TEAM_K8S_VERIFY_NAMESPACE: "agent-tests",
      AI_DEV_TEAM_K8S_VERIFY_PVC: "ws-pvc",
      AI_DEV_TEAM_K8S_VERIFY_IMAGE: "img:1",
      NODE_NAME: "n2"
    });
    expect(cfg).toMatchObject({ enabled: true, namespace: "agent-tests", pvcClaim: "ws-pvc", image: "img:1", node: "n2" });
  });
});
