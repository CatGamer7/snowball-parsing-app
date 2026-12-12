"""SNO-27: actual GLiNER + collection pause/resume/stop at controlled boundaries."""
import argparse
import asyncio
from datetime import datetime, timezone
import hashlib
import importlib.metadata
import json
import logging
import os
from pathlib import Path
import platform
import subprocess
import threading
import time

from api.schemas import StartRequest
from core.jobs import CollectionJobStore, CollectionStateConflict
from services.collection import run_collection
from services.ner import GLINER_ID, ner_extractor
from vk.models import VKPost

TEXT = "Анна Иванова приехала в Томск. Компания Яндекс открыла офис в России."
LABELS = ["person", "organization", "city", "country"]


class ObservedStore(CollectionJobStore):
    def __init__(self):
        super().__init__()
        self.paused_checkpoint = asyncio.Event()

    async def checkpoint(self, collection_id):
        if self.get(collection_id).status == "paused":
            self.paused_checkpoint.set()
        await super().checkpoint(collection_id)


class BoundaryNER:
    """Run actual inference, then hold its unmodified result until the controller acts."""
    def __init__(self, loop, timeout):
        self.loop, self.timeout = loop, timeout
        self.ready = [asyncio.Event(), asyncio.Event(), asyncio.Event()]
        self.release = [threading.Event(), threading.Event(), threading.Event()]
        self.attempted = self.completed = 0

    def validate_models(self, models):
        ner_extractor.validate_models(models)

    def extract(self, text, labels, threshold):
        index = self.attempted
        self.attempted += 1
        # Every prediction is computed by the real production model.
        result = ner_extractor.extract(text, labels, threshold)
        self.completed += 1
        if index < len(self.ready):
            self.loop.call_soon_threadsafe(self.ready[index].set)
            if not self.release[index].wait(self.timeout):
                raise TimeoutError("Controller did not release an actual inference result")
        return result

    def release_all(self):
        for gate in self.release:
            gate.set()


class ControlledVK:
    def __init__(self):
        self.requests_count = 0
        self.entered = self.closed = False

    async def __aenter__(self):
        self.entered = True
        return self

    async def __aexit__(self, *args):
        self.closed = True

    async def call(self, *args, **kwargs):
        self.requests_count += 1
        raise AssertionError("No VK request is expected before controlled early stop")


async def wait_boundary(event, worker, timeout):
    waiter = asyncio.create_task(event.wait())
    try:
        done, _ = await asyncio.wait((waiter, worker), timeout=timeout,
                                     return_when=asyncio.FIRST_COMPLETED)
        if waiter not in done:
            if worker.done():
                worker.result()
                raise AssertionError("Collection ended before the expected boundary")
            raise TimeoutError("Collection boundary wait timed out")
    finally:
        waiter.cancel()
        await asyncio.gather(waiter, return_exceptions=True)


def request():
    return StartRequest.model_validate({
        "token": "controlled-no-real-vk-key", "seeds": [{"type": "post", "id": "-1_1"}],
        "rules": {"models": {GLINER_ID: {"labels": LABELS}},
                  "threshold": .5, "max_depth": 2, "sample_size": 3, "top_entities": 1},
    })


async def case(name, timeout):
    store = ObservedStore()
    job = store.create()
    cid = job.collection_id
    seeds = [VKPost(id=f"-1_{index}", owner_id=-1, date=1, text=f"Пост {index}. {TEXT}")
             for index in range(1, 4)]
    client = ControlledVK()
    extractor = BoundaryNER(asyncio.get_running_loop(), timeout)
    row = {"case": name, "checks": {}, "status": "running", "phase": "start"}

    def check(condition, message):
        row["checks"][message] = bool(condition)
        if not condition:
            raise AssertionError(message)
        print("PASS " + message, flush=True)

    if name == "stop_queued":
        store.control(cid, "stop")
    started = time.perf_counter()
    worker = asyncio.create_task(run_collection(cid, seeds, 0, request(), store=store,
                                                 client_factory=lambda _: client, extractor=extractor))
    try:
        if name != "stop_queued":
            row["phase"] = "first_real_ner"
            await wait_boundary(extractor.ready[0], worker, timeout)
            before = store.get(cid)
            paused = store.control(cid, "pause")
            check(paused.status == "paused", "pause returns paused")
            check(paused.started_at == before.started_at and paused.records_count == 3,
                  "pause preserves start time and records")
            extractor.release[0].set()
            row["phase"] = "paused_checkpoint"
            await wait_boundary(store.paused_checkpoint, worker, timeout)
            await asyncio.sleep(.2)
            check(not worker.done() and extractor.attempted == extractor.completed == 1,
                  "checkpoint holds collection after one actual inference")
            check(store.get(cid) == paused, "progress remains unchanged while waiting in pause")
            if name == "pause_resume_stop":
                resumed = store.control(cid, "resume")
                check(resumed.status == "running" and resumed.started_at == before.started_at
                      and resumed.records_count == 3, "resume preserves job and data")
                row["phase"] = "second_real_ner"
                await wait_boundary(extractor.ready[1], worker, timeout)
                stopping = store.control(cid, "stop")
                check(stopping.status == "stopping" and stopping.finished_at is None,
                      "stop first returns stopping")
                extractor.release[1].set()
            else:
                stopping = store.control(cid, "stop")
                check(stopping.status == "stopping", "stop from pause returns stopping")
        row["phase"] = "finish"
        await asyncio.wait_for(asyncio.shield(worker), timeout=timeout)
        progress = store.get(cid)
        total, posts = store.get_records(cid, offset=0, limit=100)
        expected_calls = 0 if name == "stop_queued" else 2 if name == "pause_resume_stop" else 1
        check(progress.status == "stopped" and progress.stop_reason == "user_stopped"
              and progress.error is None, "terminal state is stopped/user_stopped without error")
        check(extractor.attempted == extractor.completed == expected_calls,
              "actual NER count matches controlled stop boundary")
        check(progress.finished_at is not None, "stop records finish time")
        if name == "stop_queued":
            check(progress.started_at is None and not client.entered,
                  "queued stop does not start VK or NER")
            check(total == progress.records_count == 0, "queued stop has no collected records")
        else:
            check(progress.started_at == before.started_at and progress.finished_at >= progress.started_at,
                  "start/finish timestamps remain valid")
            check(total == len(posts) == progress.records_count == 3,
                  "partial records remain available after stop")
            check({post.id for post in posts} == {post.id for post in seeds},
                  "stopped records match original seeds")
            check(client.closed, "collection client closed")
        check(progress.vk_requests_count == client.requests_count == 0,
              "stopping before search makes no VK calls")
        check(store.control(cid, "stop") == progress, "repeated stop is idempotent")
        try:
            store.control(cid, "resume")
        except CollectionStateConflict:
            check(True, "resume after stopped is rejected")
        else:
            check(False, "resume after stopped is rejected")
        row["status"] = "passed"
        row["phase"] = "completed"
    except Exception as exc:
        row["status"] = "failed"
        row["failure_type"] = type(exc).__name__
        print(f"FAIL {name}: {type(exc).__name__}; phase={row['phase']}", flush=True)
    finally:
        extractor.release_all()
        if not worker.done():
            worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
        progress = store.get(cid)
        row.update(real_ner_attempts=extractor.attempted, real_ner_completed=extractor.completed,
                   final_collection_status=progress.status, stop_reason=progress.stop_reason,
                   collection_error_code=progress.error.code if progress.error else None,
                   records_count=progress.records_count, simulated_vk_calls=client.requests_count,
                   real_vk_calls=0, wall_seconds=round(time.perf_counter() - started, 3))
    return row


def save(path, report):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def environment():
    root = Path(__file__).resolve().parents[2]
    def revision(*args):
        result = subprocess.run(["git", "-C", str(root), "rev-parse", *args],
                                capture_output=True, text=True, check=False)
        return result.stdout.strip() if result.returncode == 0 else None
    paths = ["backend/services/collection.py", "backend/services/ner.py", "backend/core/jobs.py",
             "backend/vk/client.py", "ml/gliner/gliner_inference.py",
             "backend/scripts/check_collection_controls.py"]
    return {"git_head": revision("HEAD"), "merge_head": revision("-q", "--verify", "MERGE_HEAD"),
            "source_sha256": {p: hashlib.sha256((root/p).read_bytes()).hexdigest() for p in paths},
            "python": platform.python_version(), "device": "cpu", "model": GLINER_ID,
            "versions": {p: importlib.metadata.version(p) for p in ("torch", "gliner", "transformers")},
            "notes": "Real inference outputs held briefly at the return boundary; outputs are never replaced."}


async def run(args, report):
    print("Warming real GLiNER on CPU...", flush=True)
    start = time.perf_counter()
    await asyncio.to_thread(ner_extractor.extract, TEXT, LABELS, .5)
    report["warmup_seconds"] = round(time.perf_counter() - start, 3)
    save(args.output, report)
    for name in ("stop_queued", "pause_resume_stop", "pause_stop"):
        print("Case: " + name, flush=True)
        row = await case(name, args.timeout)
        report["cases"].append(row)
        save(args.output, report)
        if row["status"] != "passed":
            return 1
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=120)
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("timeout must be positive")
    os.environ["SNOWBALL_DEVICE"] = "cpu"
    logging.disable(logging.CRITICAL)
    report = {"created_at": datetime.now(timezone.utc).isoformat(), "environment": environment(),
              "cases": [], "status": "running", "mode": "real GLiNER; controlled VK and inference return boundaries"}
    try:
        code = asyncio.run(run(args, report))
        report["status"] = "passed" if code == 0 else "failed"
    except KeyboardInterrupt:
        code = 130
        report["status"] = "interrupted"
    except Exception as exc:
        code = 1
        report["status"] = "failed"
        report["failure_type"] = type(exc).__name__
    report["finished_at"] = datetime.now(timezone.utc).isoformat()
    save(args.output, report)
    print(f"RESULT: {report['status']}; cases={len(report['cases'])}")
    print(f"Report: {args.output.resolve()}")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
