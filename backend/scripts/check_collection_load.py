"""SNO-27: controlled collection load with real GLiNER on CPU (Windows)."""
import argparse
import asyncio
import ctypes
from ctypes import wintypes
import gc
import hashlib
import importlib.metadata
import json
import logging
import os
from pathlib import Path
import platform
import statistics
import subprocess
import threading
import time
from datetime import datetime, timezone

from api.schemas import StartRequest
from core.jobs import CollectionJobStore
from services import collection
from services.ner import GLINER_ID, ner_extractor
from vk.models import VKPost

LABELS = ["person", "organization", "city", "country"]


def text_for(number, length):
    people = ["Анна Иванова", "Иван Петров", "Мария Соколова", "Павел Орлов", "Ольга Смирнова"]
    cities = ["Томске", "Москве", "Казани", "Омске", "Новосибирске"]
    sentence = (f"{people[number % 5]} выступает на конференции в {cities[number % 5]}. "
                "Компания Яндекс открыла новый офис в России. "
                "Участники обсуждают научные проекты и развитие образования. ")
    prefix = f"Публикация номер {number}. "
    return (prefix + sentence * (length // len(sentence) + 2))[:length]


def make_posts(count, length):
    return [VKPost(id=f"-900001_{i}", owner_id=-900001, date=1700000000,
                   text=text_for(i, length)) for i in range(1, count + 1)]


class OfflineVKClient:
    """Only the VK transport is synthetic; VKDataSource parses these API items."""
    def __init__(self, length):
        self.length = length
        self.requests_count = 0
        self.closed = False
        self.queries = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        self.closed = True

    async def call(self, method, **params):
        if method != "newsfeed.search":
            raise ValueError("Unexpected VK method in post-seed workload")
        self.requests_count += 1
        self.queries.append(collection.normalize_entity(params["q"])[0])
        await asyncio.sleep(0)
        return {"items": [
            {"id": collection.MAX_RECORDS + i, "owner_id": -900001,
             "text": text_for(collection.MAX_RECORDS + i, self.length), "date": 1700000000}
            for i in range(1, min(params["count"], collection.POSTS_PER_QUERY) + 1)
        ]}


class MeasuredNER:
    """Measure calls while delegating every prediction to the production extractor."""
    def __init__(self):
        self.attempted = 0
        self.seconds = []
        self.characters = 0

    def validate_models(self, models):
        return ner_extractor.validate_models(models)

    def extract(self, text, labels, threshold):
        self.attempted += 1
        started = time.perf_counter()
        result = ner_extractor.extract(text, labels, threshold)
        self.seconds.append(time.perf_counter() - started)
        self.characters += len(text)
        if len(self.seconds) == 1 or len(self.seconds) % 10 == 0:
            print(f"  real NER calls completed: {len(self.seconds)}", flush=True)
        return result


def windows_memory_reader():
    if os.name != "nt":
        raise RuntimeError("This memory measurement implementation requires Windows")

    class Counters(ctypes.Structure):
        _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD)] + [
            (name, ctypes.c_size_t) for name in (
                "PeakWorkingSetSize", "WorkingSetSize", "QuotaPeakPagedPoolUsage",
                "QuotaPagedPoolUsage", "QuotaPeakNonPagedPoolUsage",
                "QuotaNonPagedPoolUsage", "PagefileUsage", "PeakPagefileUsage")]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    psapi = ctypes.WinDLL("psapi", use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.GetCurrentProcess.argtypes = []
    get_info = psapi.GetProcessMemoryInfo
    get_info.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
    get_info.restype = wintypes.BOOL
    handle = kernel.GetCurrentProcess()

    def read():
        counters = Counters()
        counters.cb = ctypes.sizeof(counters)
        if not get_info(handle, ctypes.byref(counters), counters.cb):
            raise ctypes.WinError(ctypes.get_last_error())
        return counters.WorkingSetSize / 1048576
    return read


class MemorySample:
    def __init__(self, reader):
        self.reader = reader
        self.stop = threading.Event()
        self.error = None

    def __enter__(self):
        self.baseline = self.peak = self.reader()
        self.samples = 1
        self.thread = threading.Thread(target=self._poll, daemon=True)
        self.thread.start()
        return self

    def _poll(self):
        try:
            while not self.stop.wait(0.1):
                self.peak = max(self.peak, self.reader())
                self.samples += 1
        except Exception as exc:
            self.error = type(exc).__name__

    def __exit__(self, *args):
        self.stop.set()
        self.thread.join()
        self.end = self.reader()
        self.peak = max(self.peak, self.end)
        self.samples += 1
        if self.error:
            raise RuntimeError("Memory sampler failed: " + self.error)

    def result(self):
        return {"working_set_start_mib": round(self.baseline, 2),
                "working_set_sampled_peak_mib": round(self.peak, 2),
                "working_set_end_mib": round(self.end, 2),
                "working_set_peak_increase_mib": round(self.peak - self.baseline, 2),
                "memory_samples": self.samples, "sample_interval_seconds": 0.1}


async def run_case(size, sample_size, length, reader, limit_case=False):
    seeds = make_posts(size, length)
    fixture_hash = hashlib.sha256("\n".join(post.text for post in seeds).encode()).hexdigest()
    request = StartRequest.model_validate({
        "token": "offline-no-vk-token", "seeds": [{"type": "post", "id": seeds[0].id}],
        "rules": {"models": {GLINER_ID: {"labels": LABELS}}, "threshold": 0.5,
                  "max_depth": 1, "sample_size": sample_size, "top_entities": 1},
    })
    store = CollectionJobStore()
    job = store.create()
    client = OfflineVKClient(length)
    measured = MeasuredNER()
    started = time.perf_counter()
    cpu_started = time.process_time()
    with MemorySample(reader) as memory:
        await collection.run_collection(
            job.collection_id, seeds, 0, request, store=store,
            client_factory=lambda _: client, extractor=measured)
    elapsed = time.perf_counter() - started
    cpu_seconds = time.process_time() - cpu_started
    progress = store.get(job.collection_id)
    total, records = store.get_records(job.collection_id, offset=0, limit=collection.MAX_RECORDS)
    expected = min(collection.MAX_RECORDS, size + client.requests_count * collection.POSTS_PER_QUERY)
    checks = {
        "completed_without_error": progress.status == "completed" and progress.error is None,
        "all_sampled_posts_reached_real_ner": measured.attempted == len(measured.seconds) == sample_size,
        "records_match_expected": total == len(records) == progress.records_count == expected,
        "unique_record_keys": len({post.key for post in records}) == total,
        "nonblank_records": all(post.text.strip() for post in records),
        "original_seeds_preserved": {post.key for post in seeds}.issubset({post.key for post in records}),
        "client_closed": client.closed,
        "simulated_calls_accounted": progress.vk_requests_count == client.requests_count <= 1,
        "valid_termination": progress.stop_reason in {"max_depth", "no_new_entities", "record_limit"},
    }
    outcome = "passed" if all(checks.values()) else "failed"
    if limit_case and outcome == "passed" and progress.stop_reason != "record_limit":
        outcome = "inconclusive"
    result = {
        "kind": "record_limit" if limit_case else "inference_load",
        "seed_posts": size, "sample_size": sample_size, "text_characters": length,
        "fixture_sha256": fixture_hash, "outcome": outcome, "checks": checks,
        "collection_status": progress.status, "stop_reason": progress.stop_reason,
        "error_code": progress.error.code if progress.error else None,
        "records_count": total, "expansion_level": progress.expansion_level,
        "real_ner_attempts": measured.attempted, "real_ner_completed": len(measured.seconds),
        "real_ner_input_characters": measured.characters,
        "simulated_vk_calls": client.requests_count, "real_vk_calls": 0,
        "wall_seconds": round(elapsed, 3), "process_cpu_seconds": round(cpu_seconds, 3),
        "ner_seconds_sum": round(sum(measured.seconds), 3),
        "ner_seconds_median": round(statistics.median(measured.seconds), 3) if measured.seconds else None,
        "ner_calls_per_second": round(len(measured.seconds) / elapsed, 3), **memory.result(),
    }
    return result


def save_report(path, report):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def metadata():
    root = Path(__file__).resolve().parents[2]
    files = ["backend/services/collection.py", "backend/services/ner.py", "backend/core/jobs.py",
             "backend/api/schemas.py", "ml/gliner/gliner_inference.py"]
    revision = subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"],
                              capture_output=True, text=True, check=False)
    versions = {name: importlib.metadata.version(name) for name in ("torch", "gliner", "transformers")}
    return {"created_at": datetime.now(timezone.utc).isoformat(), "git_head": revision.stdout.strip(),
            "source_sha256": {name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in files},
            "python": platform.python_version(), "platform": platform.platform(),
            "processor": platform.processor(), "logical_cpus": os.cpu_count(), "versions": versions,
            "device": "cpu", "model": GLINER_ID, "labels": LABELS, "threshold": 0.5,
            "max_records_unmodified": collection.MAX_RECORDS,
            "vk": "controlled transport, no real requests", "ner": "production GLiNERExtractor",
            "fixture": "synthetic Russian template texts; no NER quality assessment"}


async def benchmark(args, report):
    reader = windows_memory_reader()
    print("Loading/warming real GLiNER on CPU; this phase is measured separately...", flush=True)
    start = time.perf_counter()
    with MemorySample(reader) as memory:
        await asyncio.to_thread(ner_extractor.extract, text_for(0, args.text_chars), LABELS, 0.5)
    report["warmup"] = {"load_and_first_inference_seconds": round(time.perf_counter() - start, 3),
                        **memory.result()}
    import torch
    report["environment"]["torch_threads"] = torch.get_num_threads()
    save_report(args.output, report)
    cases = [(size, size, False) for size in args.sizes]
    if args.record_limit_check:
        cases.append((collection.MAX_RECORDS - 10, 10, True))
    for size, sample, is_limit in cases:
        for repeat in range(1, args.repeats + 1):
            gc.collect()
            print(f"Case: seeds={size}, real NER sample={sample}, repeat={repeat}", flush=True)
            row = await run_case(size, sample, args.text_chars, reader, is_limit)
            row["repeat"] = repeat
            report["runs"].append(row)
            save_report(args.output, report)
            print(f"  {row['outcome']}: {row['real_ner_completed']} NER calls, "
                  f"{row['wall_seconds']}s, sampled peak {row['working_set_sampled_peak_mib']} MiB", flush=True)
            if row["outcome"] == "failed":
                return 1
    return 2 if any(row["outcome"] == "inconclusive" for row in report["runs"]) else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sizes", type=int, nargs="+", default=[10, 50, 100])
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--text-chars", type=int, default=320)
    parser.add_argument("--record-limit-check", action="store_true")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if any(not 1 <= size <= 1000 for size in args.sizes):
        parser.error("sizes must be from 1 to 1000; do not exceed production sample_size")
    if not 1 <= args.repeats <= 10 or not 128 <= args.text_chars <= 4000:
        parser.error("repeats must be 1..10 and text-chars 128..4000")
    if args.output.exists():
        parser.error("output file already exists; choose another filename")
    os.environ["SNOWBALL_DEVICE"] = "cpu"
    logging.disable(logging.CRITICAL)
    report = {"environment": metadata(), "runs": [], "completed": False}
    try:
        code = asyncio.run(benchmark(args, report))
        report["completed"] = True
        report["exit_code"] = code
    except KeyboardInterrupt:
        code = 130
        report["failure"] = "interrupted"
    except Exception as exc:
        code = 1
        report["failure"] = type(exc).__name__
    finally:
        save_report(args.output, report)
    print(f"Report: {args.output.resolve()}; exit_code={code}")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
