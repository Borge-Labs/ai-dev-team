#!/usr/bin/env python3
"""Run one benchmark arm with bounded per-case retries.

Generated workspaces, logs, predictions, and score artifacts stay outside this
tracked script. The runner records a top-level aggregate per case and can retry
zero-prediction/time-out attempts without blocking a worker indefinitely.
"""

import argparse
import json
import os
import signal
import subprocess
import sys
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from pathlib import Path


ACTIVE_PROCS = set()
ACTIVE_PROCS_LOCK = threading.Lock()
SHUTTING_DOWN = threading.Event()
FAILED_STATUSES = {"pipeline.failed", "pipeline.aborted"}


def read_jsonl(path):
    return [json.loads(line) for line in Path(path).read_text().splitlines() if line.strip()]


def safe_name(value):
    return "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in value)


def sum_summary_costs(artifacts_dir):
    costs = []
    statuses = []
    for path in artifacts_dir.glob("*.summary.json"):
        try:
            summary = json.loads(path.read_text())
        except json.JSONDecodeError:
            continue
        costs.append(float(summary.get("cost_usd") or summary.get("costUsd") or 0))
        statuses.append(summary.get("status"))
    return sum(costs), statuses


def terminate_process_group(proc):
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait(timeout=10)


def register_proc(proc):
    with ACTIVE_PROCS_LOCK:
        ACTIVE_PROCS.add(proc)


def unregister_proc(proc):
    with ACTIVE_PROCS_LOCK:
        ACTIVE_PROCS.discard(proc)


def terminate_active_processes():
    with ACTIVE_PROCS_LOCK:
        procs = list(ACTIVE_PROCS)
    for proc in procs:
        if proc.poll() is None:
            terminate_process_group(proc)


def handle_shutdown(signum, _frame):
    if not SHUTTING_DOWN.is_set():
        SHUTTING_DOWN.set()
        terminate_active_processes()


def run_attempt(args, row, case_root, index, total, attempt, max_attempts):
    instance_id = row["instance_id"]
    attempt_dir = case_root / f"attempt-{attempt:02d}"
    attempt_dir.mkdir(parents=True, exist_ok=True)
    (attempt_dir / "input.jsonl").write_text(json.dumps(row) + "\n")
    workspace_root = attempt_dir / "workspaces"
    artifacts_dir = attempt_dir / "artifacts"
    workspace_root.mkdir(parents=True, exist_ok=True)
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    log_path = attempt_dir / "run.log"
    pred_path = attempt_dir / "preds.jsonl"
    cmd = [
        "npm", "exec", "--yes", "pnpm@11.11.0", "--", "exec", "tsx",
        "apps/runner/src/bench.ts", "swe",
        "--config", str(args.config),
        "--input", str(attempt_dir / "input.jsonl"),
        "--output", str(pred_path),
        "--workspace-root", str(workspace_root),
        "--artifacts-dir", str(artifacts_dir),
        "--engine", "pi",
        "--prefix", f"ai-dev-team-bench-{args.arm}",
        "--job-size", args.job_size,
    ]

    started = time.time()
    timed_out = False
    with log_path.open("w") as log:
        log.write(f"[{index}/{total}] {instance_id} attempt {attempt}/{max_attempts}\n")
        log.flush()
        proc = subprocess.Popen(
            cmd,
            cwd=args.repo_root,
            env=os.environ.copy(),
            stdout=log,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )
        register_proc(proc)
        try:
            returncode = proc.wait(timeout=args.case_timeout_seconds)
        except subprocess.TimeoutExpired:
            timed_out = True
            terminate_process_group(proc)
            returncode = -signal.SIGTERM
            log.write(f"\nTIMEOUT after {args.case_timeout_seconds}s; terminated process group.\n")
            log.flush()
        finally:
            unregister_proc(proc)
    elapsed = time.time() - started

    preds = read_jsonl(pred_path) if pred_path.exists() else []
    total_cost, statuses = sum_summary_costs(artifacts_dir)
    return {
        "attempt": attempt,
        "attemptDir": str(attempt_dir),
        "artifactsDir": str(artifacts_dir),
        "elapsed_seconds": elapsed,
        "log": str(log_path),
        "non_empty_patches": sum(1 for pred in preds if str(pred.get("model_patch") or pred.get("patch") or "").strip()),
        "predictions": len(preds),
        "predictionsPath": str(pred_path) if pred_path.exists() else None,
        "returncode": returncode,
        "statuses": statuses,
        "timedOut": timed_out,
        "totalCostUsd": total_cost,
    }


def should_retry(args, attempt_result):
    if args.retry_failed_status and any(status in FAILED_STATUSES for status in attempt_result.get("statuses", [])):
        return True
    if args.retry_empty_predictions and attempt_result["predictions"] <= 0:
        return True
    if args.retry_empty_patches and attempt_result["non_empty_patches"] <= 0:
        return True
    return attempt_result["returncode"] != 0 and attempt_result["predictions"] <= 0


def run_case(args, row, index, total):
    instance_id = row["instance_id"]
    case_root = args.run_root / f"case-{index:02d}-{safe_name(instance_id)}"
    aggregate_path = case_root / "aggregate.json"
    if args.resume and aggregate_path.exists():
        try:
            existing = json.loads(aggregate_path.read_text())
        except json.JSONDecodeError:
            existing = {}
        should_rerun_empty_predictions = args.retry_empty_predictions and existing.get("predictions", 0) <= 0
        should_rerun_empty_patches = args.retry_empty_patches and existing.get("non_empty_patches", 0) <= 0
        should_rerun_failed_status = args.retry_failed_status and any(status in FAILED_STATUSES for status in existing.get("statuses", []))
        if existing.get("predictions", 0) > 0 and not should_rerun_empty_patches and not should_rerun_failed_status:
            return existing
        if not should_rerun_empty_predictions and not should_rerun_empty_patches and not should_rerun_failed_status and existing.get("returncode") == 0:
            return existing

    case_root.mkdir(parents=True, exist_ok=True)
    attempts = []
    max_attempts = args.retries + 1
    selected = None
    for attempt in range(1, max_attempts + 1):
        if SHUTTING_DOWN.is_set():
            break
        result = run_attempt(args, row, case_root, index, total, attempt, max_attempts)
        attempts.append(result)
        selected = result
        if attempt == max_attempts or not should_retry(args, result):
            break
        if SHUTTING_DOWN.wait(args.retry_delay_seconds):
            break

    if selected is None:
        selected = {
            "log": None,
            "non_empty_patches": 0,
            "predictions": 0,
            "predictionsPath": None,
            "returncode": -signal.SIGTERM,
            "statuses": ["interrupted"],
            "timedOut": False,
            "totalCostUsd": 0,
        }
    out = {
        "arm": args.arm,
        "attempts": attempts,
        "case": str(case_root),
        "elapsed_seconds": sum(float(item.get("elapsed_seconds") or 0) for item in attempts),
        "index": index,
        "instance_id": instance_id,
        "log": selected.get("log") if selected else None,
        "non_empty_patches": selected.get("non_empty_patches", 0) if selected else 0,
        "predictions": selected.get("predictions", 0) if selected else 0,
        "predictionsPath": selected.get("predictionsPath") if selected else None,
        "returncode": selected.get("returncode") if selected else None,
        "statuses": selected.get("statuses", []) if selected else [],
        "timedOut": any(item.get("timedOut") for item in attempts),
        "totalCostUsd": sum(float(item.get("totalCostUsd") or 0) for item in attempts),
    }
    aggregate_path.write_text(json.dumps(out, indent=2, sort_keys=True) + "\n")
    return out


def main():
    signal.signal(signal.SIGINT, handle_shutdown)
    signal.signal(signal.SIGTERM, handle_shutdown)

    parser = argparse.ArgumentParser()
    parser.add_argument("--arm", required=True)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--run-root", required=True, type=Path)
    parser.add_argument("--final-summary", required=True, type=Path)
    parser.add_argument("--repo-root", default=Path.cwd(), type=Path)
    parser.add_argument("--max-workers", default=4, type=int)
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--case-timeout-seconds", default=900, type=int)
    parser.add_argument("--retries", default=0, type=int)
    parser.add_argument("--retry-delay-seconds", default=5, type=float)
    parser.add_argument("--retry-empty-predictions", action="store_true")
    parser.add_argument("--retry-empty-patches", action="store_true")
    parser.add_argument("--retry-failed-status", action="store_true")
    parser.add_argument("--job-size", default="standard")
    args = parser.parse_args()
    args.config = args.config.resolve()
    args.input = args.input.resolve()
    args.output = args.output.resolve()
    args.run_root = args.run_root.resolve()
    args.final_summary = args.final_summary.resolve()
    args.repo_root = args.repo_root.resolve()

    rows = read_jsonl(args.input)
    args.run_root.mkdir(parents=True, exist_ok=True)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.final_summary.parent.mkdir(parents=True, exist_ok=True)

    results = []
    executor = ThreadPoolExecutor(max_workers=args.max_workers)
    try:
        pending = {executor.submit(run_case, args, row, index, len(rows)) for index, row in enumerate(rows, start=1)}
        while pending and not SHUTTING_DOWN.is_set():
            done, pending = wait(pending, timeout=1, return_when=FIRST_COMPLETED)
            for future in done:
                result = future.result()
                results.append(result)
                print(
                    f"[{len(results)}/{len(rows)}] {result['instance_id']} rc={result['returncode']} "
                    f"preds={result['predictions']} nonempty={result['non_empty_patches']} "
                    f"attempts={len(result.get('attempts') or [])} cost=${float(result['totalCostUsd']):.4f}",
                    flush=True,
                )
        if SHUTTING_DOWN.is_set():
            terminate_active_processes()
            for future in pending:
                future.cancel()
            executor.shutdown(wait=True, cancel_futures=True)
            print("interrupted; terminated active benchmark children", file=sys.stderr, flush=True)
            sys.exit(130)
    finally:
        executor.shutdown(wait=True, cancel_futures=True)

    results.sort(key=lambda item: item["index"])
    predictions = []
    for result in results:
        pred_path = result.get("predictionsPath")
        if pred_path and Path(pred_path).exists():
            predictions.extend(read_jsonl(Path(pred_path)))
    args.output.write_text("".join(json.dumps(pred) + "\n" for pred in predictions))
    summary = {
        "arm": args.arm,
        "instances_requested": len(rows),
        "instances_written": len(predictions),
        "non_empty_patches": sum(1 for pred in predictions if str(pred.get("model_patch") or "").strip()),
        "output": str(args.output),
        "results": results,
        "run_root": str(args.run_root),
        "total_cost_usd": sum(float(result.get("totalCostUsd") or 0) for result in results),
    }
    args.final_summary.write_text(json.dumps(summary, indent=2, sort_keys=True) + "\n")
    print(json.dumps({k: summary[k] for k in ("arm", "instances_written", "non_empty_patches", "total_cost_usd", "output")}, indent=2))
    if any(result["predictions"] <= 0 for result in results):
        sys.exit(1)


if __name__ == "__main__":
    main()
