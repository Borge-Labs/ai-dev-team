import { request as httpsRequest } from "node:https";
import { readFileSync, existsSync } from "node:fs";
import { relative, isAbsolute } from "node:path";

// Isolated verification via a transient sibling Kubernetes Job.
//
// Why: podman-in-pod is blocked here (unprivileged k8s userns locks the rootfs mounts, so podman's
// layer-extractor can't run). Instead the runner asks the API server to launch a short-lived Job that
// mounts the workspace PVC READ-ONLY on the same node, copies it to a writable tmp dir, installs the
// repo's own deps, and runs the test command. The Job pod carries NO runner secrets
// (automountServiceAccountToken: false, only CI/PYTHONUNBUFFERED in env), so a hostile dependency in a
// built repo can't read the provider/DB/GitHub credentials the runner holds. This is the "isolated,
// any-repo, no-privilege" verification path.

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
export const INFRA_SENTINEL = "__ADT_VERIFY_INFRA__";

export interface K8sVerifyConfig {
  enabled: boolean;
  namespace: string;
  pvcClaim: string;     // the workspaces PVC the runner mounts
  workspaceRoot: string; // the runner's mount path for that PVC, e.g. /workspaces
  image: string;        // image for the verify pod (the runner image has python+pip+node+pytest)
  node: string | null;  // runner node - the Job must co-locate to mount the RWO PVC
}

export function k8sVerifyConfigFromEnv(env: NodeJS.ProcessEnv = process.env): K8sVerifyConfig | null {
  if (env.AI_DEV_TEAM_K8S_VERIFY !== "1") return null;
  const namespace = env.AI_DEV_TEAM_K8S_VERIFY_NAMESPACE
    ?? (existsSync(`${SA_DIR}/namespace`) ? readFileSync(`${SA_DIR}/namespace`, "utf8").trim() : "");
  const pvcClaim = env.AI_DEV_TEAM_K8S_VERIFY_PVC ?? "";
  const image = env.AI_DEV_TEAM_K8S_VERIFY_IMAGE ?? "";
  if (!namespace || !pvcClaim || !image) return null;
  return {
    enabled: true,
    namespace,
    pvcClaim,
    workspaceRoot: env.AI_DEV_TEAM_K8S_VERIFY_WORKSPACE_ROOT ?? "/workspaces",
    image,
    node: env.NODE_NAME ?? null
  };
}

interface SaCreds { token: string; ca: string; host: string; port: string; }

function inClusterCreds(): SaCreds | null {
  try {
    const token = readFileSync(`${SA_DIR}/token`, "utf8").trim();
    const ca = readFileSync(`${SA_DIR}/ca.crt`, "utf8");
    const host = process.env.KUBERNETES_SERVICE_HOST ?? "";
    const port = process.env.KUBERNETES_SERVICE_PORT ?? "443";
    if (!token || !host) return null;
    return { token, ca, host, port };
  } catch { return null; }
}

interface ApiResult { status: number; body: any; }

function k8sApi(creds: SaCreds, method: string, path: string, body?: unknown): Promise<ApiResult> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: creds.host,
        port: creds.port,
        path,
        method,
        ca: creds.ca,
        headers: {
          Authorization: `Bearer ${creds.token}`,
          Accept: "application/json",
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {})
        },
        timeout: 30_000
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: any = text;
          try { parsed = text ? JSON.parse(text) : null; } catch { /* logs endpoint returns plain text */ }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("k8s api timeout")));
    if (payload) req.write(payload);
    req.end();
  });
}

// Workspace-relative subPath under the PVC (so the Job mounts ONLY this workspace, not all of them).
export function workspaceSubPath(config: K8sVerifyConfig, workspacePath: string): string | null {
  const rel = relative(config.workspaceRoot, workspacePath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null; // outside the PVC mount
  return rel;
}

export interface K8sVerifyJobSpec {
  name: string;
  setup: string | null;
  command: string;       // already-quoted shell command line to run after setup
  subPath: string;
  timeoutSeconds: number;
}

// Build the Job manifest. Kept pure + exported so the security-critical bits (no secret env, no SA
// token, read-only workspace, same node) are unit-tested without a cluster.
export function buildVerifyJobManifest(config: K8sVerifyConfig, spec: K8sVerifyJobSpec): Record<string, unknown> {
  // Guard copy + setup with a sentinel: a failing `pip install` (network/deps) is an INFRA problem, not
  // a test failure, so it must route to "environment skipped" - not red the gate. Only the final test
  // command's exit code is the test verdict.
  const inner = [
    "set -o pipefail",
    `cp -a /work/. /tmp/ws && cd /tmp/ws || { echo "${INFRA_SENTINEL} copy failed"; exit 70; }`,
    ...(spec.setup ? [`( ${spec.setup} ) || { echo "${INFRA_SENTINEL} setup failed"; exit 70; }`] : []),
    `( ${spec.command} )`
  ].join("\n");
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name: spec.name, namespace: config.namespace, labels: { app: "ai-dev-team-runner", "ai-dev-team/role": "verify" } },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: spec.timeoutSeconds,
      ttlSecondsAfterFinished: 180,
      template: {
        metadata: { labels: { app: "ai-dev-team-runner", "ai-dev-team/role": "verify" } },
        spec: {
          restartPolicy: "Never",
          ...(config.node ? { nodeName: config.node } : {}),
          automountServiceAccountToken: false, // the verify pod must NOT get an API token
          containers: [
            {
              name: "verify",
              image: config.image,
              // bash -c (NOT -lc): a login shell re-runs /etc/profile and resets PATH, dropping the
              // image's venv/toolchain dirs (e.g. /opt/venv/bin), so `pip` would vanish. Non-login
              // inherits the image's ENV PATH.
              command: ["bash", "-c", inner],
              workingDir: "/tmp",
              // Deliberately minimal env: NO runner secrets reach the built repo's deps/tests.
              env: [
                { name: "CI", value: "1" },
                { name: "PYTHONUNBUFFERED", value: "1" },
                { name: "PIP_DISABLE_PIP_VERSION_CHECK", value: "1" },
                { name: "NPM_CONFIG_PRODUCTION", value: "false" }
              ],
              volumeMounts: [{ name: "ws", mountPath: "/work", readOnly: true, subPath: spec.subPath }],
              resources: { requests: { cpu: "250m", memory: "512Mi" }, limits: { cpu: "2", memory: "4Gi" } }
            }
          ],
          volumes: [{ name: "ws", persistentVolumeClaim: { claimName: config.pvcClaim, readOnly: true } }]
        }
      }
    }
  };
}

export interface K8sVerifyResult { success: boolean; stdout: string; stderr: string; durationMs: number; infraError: string | null; }

function jobName(subPath: string, salt: number): string {
  const slug = subPath.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "ws";
  return `adt-verify-${slug}-${salt.toString(36)}`;
}

// Create the Job, poll to completion, collect logs, delete. Returns the test outcome, or infraError set
// when the Job machinery itself failed (mount/setup) - the caller routes infraError to "environment
// skipped", never to a false test failure.
export async function runK8sVerification(
  config: K8sVerifyConfig,
  workspacePath: string,
  setup: string | null,
  command: string,
  timeoutMs: number,
  opts: { now: () => number; sleep: (ms: number) => Promise<void> } = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }
): Promise<K8sVerifyResult> {
  const startedAt = opts.now();
  const creds = inClusterCreds();
  const fail = (infra: string): K8sVerifyResult => ({ success: false, stdout: "", stderr: infra, durationMs: opts.now() - startedAt, infraError: infra });
  if (!creds) return fail("not running in-cluster (no service account)");
  const sub = workspaceSubPath(config, workspacePath);
  if (!sub) return fail(`workspace ${workspacePath} is outside the PVC root ${config.workspaceRoot}`);

  const timeoutSeconds = Math.max(60, Math.ceil(timeoutMs / 1000));
  const name = jobName(sub, Math.floor(startedAt));
  const manifest = buildVerifyJobManifest(config, { name, setup, command, subPath: sub, timeoutSeconds });
  const base = `/apis/batch/v1/namespaces/${config.namespace}/jobs`;

  const created = await k8sApi(creds, "POST", base, manifest).catch((e) => ({ status: 0, body: String(e) }));
  if (created.status !== 201 && created.status !== 200) {
    return fail(`job create failed (${created.status}): ${JSON.stringify(created.body).slice(0, 300)}`);
  }
  try {
    const deadline = startedAt + timeoutMs + 30_000; // grace over the pod-side activeDeadline
    let terminal: "succeeded" | "failed" | null = null;
    while (opts.now() < deadline) {
      await opts.sleep(4000);
      const st = await k8sApi(creds, "GET", `${base}/${name}`).catch(() => ({ status: 0, body: null }));
      const status = st.body?.status ?? {};
      if (status.succeeded >= 1) { terminal = "succeeded"; break; }
      if (status.failed >= 1) { terminal = "failed"; break; }
    }
    const logs = await fetchJobLogs(creds, config.namespace, name).catch(() => "");
    if (terminal === null) return { success: false, stdout: logs, stderr: "verify job timed out", durationMs: opts.now() - startedAt, infraError: "verify job timed out" };
    // Copy/setup failed (deps couldn't install etc.) - environment problem, never a test verdict.
    if (logs.includes(INFRA_SENTINEL)) return { success: false, stdout: logs, stderr: "verify environment setup failed", durationMs: opts.now() - startedAt, infraError: "verify environment setup failed" };
    return { success: terminal === "succeeded", stdout: logs, stderr: "", durationMs: opts.now() - startedAt, infraError: null };
  } finally {
    // Best-effort delete (ttlSecondsAfterFinished is the backstop).
    await k8sApi(creds, "DELETE", `${base}/${name}?propagationPolicy=Background`).catch(() => undefined);
  }
}

async function fetchJobLogs(creds: SaCreds, namespace: string, name: string): Promise<string> {
  const pods = await k8sApi(creds, "GET", `/api/v1/namespaces/${namespace}/pods?labelSelector=job-name%3D${name}`);
  const podName = pods.body?.items?.[0]?.metadata?.name;
  if (!podName) return "";
  const log = await k8sApi(creds, "GET", `/api/v1/namespaces/${namespace}/pods/${podName}/log?container=verify`);
  return typeof log.body === "string" ? log.body : JSON.stringify(log.body);
}
