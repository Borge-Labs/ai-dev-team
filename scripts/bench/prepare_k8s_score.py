#!/usr/bin/env python3
"""Prepare Kubernetes SWE-bench scoring tasks from a prediction file.

The heavy run artifacts live under ignored benchmark directories; this tracked
helper keeps the task/image generation logic reproducible.
"""

import argparse
import json
import subprocess
from pathlib import Path


def safe_pod_part(value):
    return "".join(ch.lower() if ch.isalnum() else "-" for ch in value).strip("-")[:48]


def shell_quote(value):
    return "'" + value.replace("'", "'\"'\"'") + "'"


def load_jsonl(path):
    return [json.loads(line) for line in Path(path).read_text().splitlines() if line.strip()]


def fallback_remote_image(instance_id, namespace, tag):
    key = f"sweb.eval.x86_64.{instance_id.lower()}:{tag}"
    if namespace:
        return f"{namespace}/{key}".replace("__", "_1776_")
    return key


def load_image_map(instances_path, namespace, tag):
    image_map = {}
    rows = load_jsonl(instances_path)
    try:
        from swebench.harness.test_spec.test_spec import make_test_spec
    except Exception:
        make_test_spec = None
    for row in rows:
        instance_id = row["instance_id"]
        if make_test_spec is not None:
            image_map[instance_id] = make_test_spec(
                row,
                namespace=namespace,
                instance_image_tag=tag,
            ).instance_image_key
        else:
            image_map[instance_id] = fallback_remote_image(instance_id, namespace, tag)
    return image_map


def kubectl_write(args, path, text):
    subprocess.run(
        [
            "kubectl",
            "-n",
            args.k8s_namespace,
            "exec",
            "-i",
            args.runner_pod,
            "-c",
            args.runner_container,
            "--",
            "sh",
            "-lc",
            f"mkdir -p {shell_quote(str(Path(path).parent))} && cat > {shell_quote(path)}",
        ],
        input=text,
        text=True,
        check=True,
    )


def kubectl_read(args, path):
    result = subprocess.run(
        [
            "kubectl",
            "-n",
            args.k8s_namespace,
            "exec",
            args.runner_pod,
            "-c",
            args.runner_container,
            "--",
            "sh",
            "-lc",
            f"cat {shell_quote(path)}",
        ],
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(f"could not read {path} from benchmark PVC:\n{result.stderr}")
    return result.stdout


def run_sh(instance_id, image, run_dir):
    return f"""#!/bin/bash
set -uo pipefail
run_dir="{run_dir}"
mkdir -p "$run_dir"
status_file="$run_dir/status.json"
cd /testbed || exit 0
{{
  echo "=== instance {instance_id} ==="
  echo "=== image {image} ==="
  echo "=== applying model patch ==="
  applied=0
  if git apply --verbose "$run_dir/patch.diff"; then
    applied=1
    apply_cmd="git apply --verbose"
  elif git apply --verbose --reject "$run_dir/patch.diff"; then
    applied=1
    apply_cmd="git apply --verbose --reject"
  elif patch --batch --fuzz=5 -p1 -i "$run_dir/patch.diff"; then
    applied=1
    apply_cmd="patch --batch --fuzz=5 -p1 -i"
  fi
  if [ "$applied" != "1" ]; then
    printf '{{"phase":"patch_apply_failed"}}\\n' > "$status_file"
    echo ">>>>> Patch Apply Failed"
    exit 0
  fi
  echo ">>>>> Applied Patch with $apply_cmd"
  git -c core.fileMode=false diff > "$run_dir/git_diff_before.diff" 2>&1 || true
  cp "$run_dir/eval.sh" /eval.sh
  chmod +x /eval.sh
  echo "=== running eval.sh ==="
  timeout 1800 /bin/bash /eval.sh > "$run_dir/test_output.txt" 2>&1
  code=$?
  echo "$code" > "$run_dir/eval.exit_code"
  if [ "$code" = "124" ]; then
    printf '\\n\\nTimeout error: 1800 seconds exceeded.\\n' >> "$run_dir/test_output.txt"
    printf '{{"phase":"timeout","exit_code":124}}\\n' > "$status_file"
  else
    printf '{{"phase":"completed","exit_code":%s}}\\n' "$code" > "$status_file"
  fi
  git -c core.fileMode=false diff > "$run_dir/git_diff_after.diff" 2>&1 || true
  echo "=== done exit=$code ==="
}} > "$run_dir/run_instance.log" 2>&1
exit 0
"""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--predictions", required=True, type=Path)
    parser.add_argument("--instances", required=True, type=Path)
    parser.add_argument("--template-tasks", required=True, type=Path)
    parser.add_argument("--template-runs", required=True, type=Path)
    parser.add_argument("--local-score-root", required=True, type=Path)
    parser.add_argument("--remote-score-root", required=True)
    parser.add_argument("--arm", required=True)
    parser.add_argument("--arm-short", required=True)
    parser.add_argument("--pod-prefix", required=True)
    parser.add_argument("--k8s-namespace", default="ai-dev-team-bench")
    parser.add_argument("--runner-pod", required=True)
    parser.add_argument("--runner-container", default="runner")
    parser.add_argument("--image-namespace", default="swebench")
    parser.add_argument("--instance-image-tag", default="latest")
    args = parser.parse_args()

    predictions = {row["instance_id"]: row for row in load_jsonl(args.predictions)}
    template_tasks = json.loads(args.template_tasks.read_text())
    image_map = load_image_map(args.instances, args.image_namespace, args.instance_image_tag)
    args.local_score_root.mkdir(parents=True, exist_ok=True)
    tasks = []
    empty = []

    for task in template_tasks:
        instance_id = task["instance_id"]
        pred = predictions.get(instance_id)
        patch = (pred or {}).get("model_patch") or ""
        if not patch.strip():
            empty.append(instance_id)
        image = image_map.get(instance_id) or fallback_remote_image(
            instance_id,
            args.image_namespace,
            args.instance_image_tag,
        )
        local_run = args.local_score_root / "runs" / args.arm / instance_id
        remote_run = f"{args.remote_score_root}/runs/{args.arm}/{instance_id}"
        local_run.mkdir(parents=True, exist_ok=True)
        local_eval = args.template_runs / instance_id / "eval.sh"
        eval_text = (
            local_eval.read_text()
            if local_eval.exists()
            else kubectl_read(args, f"{task['run_dir']}/eval.sh")
        )
        run_text = run_sh(instance_id, image, remote_run)
        (local_run / "patch.diff").write_text(patch)
        (local_run / "eval.sh").write_text(eval_text)
        (local_run / "run.sh").write_text(run_text)
        kubectl_write(args, f"{remote_run}/patch.diff", patch)
        kubectl_write(args, f"{remote_run}/eval.sh", eval_text)
        kubectl_write(args, f"{remote_run}/run.sh", run_text)
        tasks.append(
            {
                "arm": args.arm,
                "arm_short": args.arm_short,
                "run_id": args.pod_prefix,
                "index": task["index"],
                "instance_id": instance_id,
                "pod_name": f"{args.pod_prefix}-{task['index']:02d}-{safe_pod_part(instance_id)}",
                "image": image,
                "run_dir": remote_run,
                "model_name_or_path": args.arm,
            }
        )

    (args.local_score_root / "tasks.json").write_text(
        json.dumps(tasks, indent=2, sort_keys=True) + "\n"
    )
    summary = {
        "arm": args.arm,
        "empty_patch_ids": empty,
        "image_namespace": args.image_namespace,
        "predictions": len(predictions),
        "tasks": len(tasks),
    }
    (args.local_score_root / "prep-summary.json").write_text(
        json.dumps(summary, indent=2, sort_keys=True) + "\n"
    )
    print(json.dumps(summary, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
