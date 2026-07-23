#!/usr/bin/env python3
"""Expose an in-cluster HTTP service on localhost via kubectl exec.

This is intentionally small and benchmark-focused. It is useful when a host
benchmark needs to call a ClusterIP service but `kubectl port-forward` is not
stable enough for long model requests. Each local HTTP request is forwarded by
running a short Node.js fetch inside an existing pod that can resolve the
cluster service DNS name.
"""

import argparse
import base64
import json
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


NODE_FETCH = r"""
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", async () => {
  try {
    const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const body = Buffer.from(request.bodyBase64 || "", "base64");
    const method = request.method || "GET";
    const path = request.path || "/";
    const baseUrl = (request.targetBaseUrl || "").replace(/\/+$/, "");
    const headers = {};
    if (request.contentType) headers["content-type"] = request.contentType;
    if (request.authorization) headers["authorization"] = request.authorization;
    const init = { method, headers };
    if (!["GET", "HEAD"].includes(method.toUpperCase())) init.body = body;
    const response = await fetch(`${baseUrl}${path}`, init);
    const responseBody = Buffer.from(await response.arrayBuffer());
    process.stdout.write(JSON.stringify({
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      body: responseBody.toString("base64")
    }));
  } catch (error) {
    process.stderr.write(String(error && error.stack ? error.stack : error));
    process.exit(1);
  }
});
"""


def build_kubectl_command(namespace, pod, container):
    return [
        "kubectl",
        "-n",
        namespace,
        "exec",
        "-i",
        pod,
        "-c",
        container,
        "--",
        "node",
        "-e",
        NODE_FETCH,
    ]


def encode_proxy_request(method, path, target_base_url, content_type, authorization, body):
    return json.dumps(
        {
            "method": method,
            "path": path,
            "targetBaseUrl": target_base_url,
            "contentType": content_type,
            "authorization": authorization,
            "bodyBase64": base64.b64encode(body).decode("ascii"),
        },
        separators=(",", ":"),
    ).encode("utf-8")


class ProxyHandler(BaseHTTPRequestHandler):
    server_version = "K8sHttpProxy/1.0"

    def do_GET(self):
        self.forward()

    def do_POST(self):
        self.forward()

    def do_HEAD(self):
        self.forward()

    def do_OPTIONS(self):
        self.forward()

    def log_message(self, fmt, *args):
        print(f"{self.address_string()} - {fmt % args}", flush=True)

    def write_body(self, body):
        try:
            self.wfile.write(body)
        except BrokenPipeError:
            print(f"{self.address_string()} - client closed connection before proxy response write", flush=True)

    def forward(self):
        length = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(length) if length else b""
        split = urlsplit(self.path)
        path = split.path + (f"?{split.query}" if split.query else "")
        content_type = self.headers.get("content-type")
        authorization = self.headers.get("authorization")
        cmd = build_kubectl_command(self.server.namespace, self.server.pod, self.server.container)
        request_envelope = encode_proxy_request(
            self.command,
            path,
            self.server.target_base_url,
            content_type,
            authorization,
            body,
        )
        result = subprocess.run(
            cmd,
            input=request_envelope,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=self.server.timeout_seconds,
        )
        if result.returncode != 0:
            message = result.stderr.decode("utf-8", errors="replace")
            self.send_response(502)
            self.send_header("content-type", "text/plain; charset=utf-8")
            self.end_headers()
            self.write_body(message.encode("utf-8"))
            return
        try:
            payload = json.loads(result.stdout)
            response_body = base64.b64decode(payload["body"])
        except Exception as exc:
            self.send_response(502)
            self.send_header("content-type", "text/plain; charset=utf-8")
            self.end_headers()
            self.write_body(f"invalid proxy response: {exc}\n".encode("utf-8"))
            return

        self.send_response(int(payload.get("status") or 502))
        for key, value in (payload.get("headers") or {}).items():
            lower = key.lower()
            if lower in {"content-encoding", "transfer-encoding", "connection", "keep-alive", "content-length"}:
                continue
            self.send_header(key, str(value))
        self.send_header("content-length", str(len(response_body)))
        self.end_headers()
        if self.command != "HEAD":
            self.write_body(response_body)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen-host", default="127.0.0.1")
    parser.add_argument("--listen-port", default=18080, type=int)
    parser.add_argument("--namespace", required=True)
    parser.add_argument("--pod", required=True)
    parser.add_argument("--container", required=True)
    parser.add_argument("--target-base-url", required=True)
    parser.add_argument("--timeout-seconds", default=900, type=int)
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.listen_host, args.listen_port), ProxyHandler)
    server.namespace = args.namespace
    server.pod = args.pod
    server.container = args.container
    server.target_base_url = args.target_base_url
    server.timeout_seconds = args.timeout_seconds
    print(
        f"proxy listening on http://{args.listen_host}:{args.listen_port} -> "
        f"{args.target_base_url} via {args.namespace}/{args.pod}:{args.container}",
        flush=True,
    )
    server.serve_forever()


if __name__ == "__main__":
    main()
