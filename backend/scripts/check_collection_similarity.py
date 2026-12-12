"""SNO-27: real GLiNER + real similarity model through the collector, controlled VK."""
import argparse
import asyncio
from datetime import datetime, timezone
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import platform
import subprocess
import time

from api.schemas import StartRequest
from core.jobs import CollectionJobStore
from services import collection
from services.ner import GLINER_ID, ner_extractor
from services.similarity import SIMILARITY_MODEL_ID, best_match, similarity_encoder
from vk.models import VKPost


TEXT = ("Анна Иванова выступила в Томске. Компания Яндекс открыла офис в Москве. "
        "Участники конференции обсуждают научные проекты и образование в России.")
OTHER = ("Рецепт домашнего хлеба: смешать муку, воду и дрожжи, замесить тесто, "
         "оставить на час и выпекать в духовке до золотистой корочки.")
LABELS = ["person", "organization", "city", "country"]


def make_post(number, text):
    return VKPost(id=f"-900002_{number}", owner_id=-900002, text=text, date=1700000000)


class ControlledVK:
    def __init__(self):
        self.requests_count = 0
        self.closed = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        self.closed = True

    async def call(self, method, **params):
        if method != "newsfeed.search" or not params.get("q"):
            raise AssertionError("Unexpected VK operation")
        self.requests_count += 1
        return {"items": [{"id": number, "owner_id": -900002, "text": text, "date": 1700000000}
                          for number, text in ((2, TEXT), (3, OTHER))]}


class RealNER:
    def __init__(self):
        self.completed = 0

    def validate_models(self, models):
        return ner_extractor.validate_models(models)

    def extract(self, text, labels, threshold):
        result = ner_extractor.extract(text, labels, threshold)
        self.completed += 1
        return result


class RealEncoder:
    def __init__(self):
        self.batches = 0
        self.texts = 0

    def encode(self, texts):
        vectors = similarity_encoder.encode(texts)
        self.batches += 1
        self.texts += len(texts)
        return vectors


async def run_case(strategy, threshold, ner, encoder):
    row = {"case": strategy or "disabled", "status": "failed", "checks": {}}
    begin = time.perf_counter()
    store = CollectionJobStore()
    job = store.create()
    client = ControlledVK()
    previous_ner, previous_batches, previous_texts = ner.completed, encoder.batches, encoder.texts
    rules = {"models": {GLINER_ID: {"labels": LABELS}}, "threshold": .3,
             "max_depth": 1, "sample_size": 1, "top_entities": 1}
    if strategy:
        rules["comparison"] = {"strategy": strategy, "threshold": threshold}
    request = StartRequest.model_validate({"token": "synthetic-no-network-token",
                                          "seeds": [{"type": "post", "id": "-900002_1"}],
                                          "rules": rules})
    try:
        await collection.run_collection(job.collection_id, [make_post(1, TEXT)], 0, request,
                                        store=store, client_factory=lambda token: client,
                                        extractor=ner, encoder=encoder)
        progress = store.get(job.collection_id)
        total, records = store.get_records(job.collection_id, offset=0, limit=100)
        found = {record.id: record for record in records}
        expected_ids = {"-900002_1", "-900002_2"} | ({"-900002_3"} if strategy is None else set())
        row.update({"final_collection_status": progress.status, "stop_reason": progress.stop_reason,
                    "collection_error_code": progress.error.code if progress.error else None,
                    "records_count": total, "rejected_by_similarity_count": progress.rejected_by_similarity_count,
                    "real_ner_completed": ner.completed - previous_ner,
                    "real_encoder_batches": encoder.batches - previous_batches,
                    "real_encoder_texts": encoder.texts - previous_texts,
                    "simulated_vk_requests": client.requests_count, "real_vk_requests": 0})
        checks = row["checks"]
        checks["collection completes one expansion without error"] = (
            progress.status == "completed" and progress.stop_reason == "max_depth"
            and progress.expansion_level == 1 and progress.error is None)
        checks["actual GLiNER inference produced a search query"] = (
            ner.completed - previous_ner == 1 and progress.selected_entities_count == 1
            and client.requests_count == progress.vk_requests_count == 1)
        checks["stored records match controlled filtering oracle"] = set(found) == expected_ids and total == len(expected_ids)
        checks["seed metadata preserved"] = found.get("-900002_1") is not None and (
            found["-900002_1"].depth == 0 and found["-900002_1"].origin.kind == "seed_post"
            and found["-900002_1"].similarity is None)
        search_records = [record for record in records if record.id != "-900002_1"]
        checks["search metadata includes genuine NER source"] = bool(search_records) and all(
            record.depth == 1 and record.origin.kind == "search"
            and record.origin.source_post_ids == ("-900002_1",)
            and record.origin.entity_confidence >= .3 for record in search_records)
        checks["rejection count matches candidates"] = progress.rejected_by_similarity_count == (1 if strategy else 0)
        if strategy:
            checks["production encoder executed for references and candidates"] = (
                encoder.batches - previous_batches == 2 and encoder.texts - previous_texts == 3)
            checks["accepted score and reference are recorded"] = bool(search_records) and all(
                record.similarity is not None and record.similarity.score >= threshold
                and record.similarity.reference_post_id == "-900002_1" for record in search_records)
        else:
            checks["disabled comparison never calls encoder"] = encoder.batches == previous_batches
            checks["disabled comparison leaves similarity null"] = all(record.similarity is None for record in records)
        checks["VK client closed and timestamps complete"] = client.closed and (
            progress.started_at is not None and progress.finished_at is not None
            and progress.finished_at >= progress.started_at)
        row["status"] = "passed" if all(checks.values()) else "failed"
    except Exception as error:
        row["error_type"] = type(error).__name__
    row["wall_seconds"] = round(time.perf_counter() - begin, 3)
    return row


def environment(root):
    def revision(*arguments):
        result = subprocess.run(["git", "-C", str(root), "rev-parse", *arguments],
                                capture_output=True, text=True, check=False)
        return result.stdout.strip() if result.returncode == 0 else None
    paths = ["backend/services/collection.py", "backend/services/similarity.py",
             "backend/services/ner.py", "backend/core/jobs.py", "backend/api/schemas.py",
             "backend/vk/source.py", "backend/scripts/check_collection_similarity.py",
             "ml/gliner/gliner_inference.py"]
    return {"git_head": revision("HEAD"), "merge_head": revision("-q", "--verify", "MERGE_HEAD"),
            "python": platform.python_version(), "device": "cpu",
            "models": {"ner": GLINER_ID, "similarity": SIMILARITY_MODEL_ID},
            "versions": {name: importlib.metadata.version(name) for name in ("torch", "transformers", "gliner")},
            "source_sha256": {p: hashlib.sha256((root / p).read_bytes()).hexdigest() for p in paths},
            "fixture_sha256": {"seed": hashlib.sha256(TEXT.encode()).hexdigest(),
                               "other": hashlib.sha256(OTHER.encode()).hexdigest()}}


async def execute(report):
    ner, encoder = RealNER(), RealEncoder()
    report["phase"] = "loading_and_warming_real_models"
    print("Loading/warming real GLiNER and multilingual MiniLM on CPU...", flush=True)
    begin = time.perf_counter()
    output = await asyncio.to_thread(ner.extract, TEXT, LABELS, .3)
    vectors = await asyncio.to_thread(encoder.encode, [TEXT, OTHER])
    if not output:
        raise AssertionError("Real GLiNER produced no entities for the fixture")
    if len(vectors) != 2 or len(vectors[0]) == 0 or len(vectors[0]) != len(vectors[1]):
        raise AssertionError("Unexpected real embedding dimensions")
    if not all(math.isfinite(value) for vector in vectors for value in vector):
        raise AssertionError("Nonfinite real embeddings")
    if not all(abs(math.fsum(value * value for value in vector) - 1) < 1e-4 for vector in vectors):
        raise AssertionError("Real embeddings are not normalized")
    _, same_score = best_match(vectors[0], {"seed": vectors[0]})
    _, other_score = best_match(vectors[1], {"seed": vectors[0]})
    if same_score - other_score <= .02:
        raise AssertionError("Fixture cannot distinguish candidates; no filtering oracle established")
    threshold = (same_score + other_score) / 2
    report["warmup_seconds"] = round(time.perf_counter() - begin, 3)
    report["oracle"] = {"same_text_score": same_score, "other_text_score": other_score,
                        "derived_comparison_threshold": threshold, "dimensions": len(vectors[0]),
                        "note": "Threshold derived from real vectors for an integration oracle, not a quality benchmark."}
    report["similarity_model_commit"] = getattr(similarity_encoder._model.config, "_commit_hash", None)
    report["phase"] = "collector_cases"
    for strategy in (None, "seed", "source"):
        row = await run_case(strategy, threshold, ner, encoder)
        report["cases"].append(row)
        print(f"Case {row['case']}: {row['status']}; actual NER={row.get('real_ner_completed', 0)}; "
              f"actual embedding texts={row.get('real_encoder_texts', 0)}", flush=True)
    report["phase"] = "completed"
    report["status"] = "passed" if len(report["cases"]) == 3 and all(
        row["status"] == "passed" for row in report["cases"]) else "failed"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    os.environ["SNOWBALL_DEVICE"] = "cpu"
    root = Path(__file__).resolve().parents[2]
    report = {"created_at": datetime.now(timezone.utc).isoformat(), "status": "failed",
              "phase": "preflight", "cases": [],
              "mode": "real GLiNER + real multilingual MiniLM; controlled VK only",
              "notes": ["No live token, VK HTTP calls or server required.",
                        "Same-text vs different-text fixture checks wiring, not semantic retrieval quality.",
                        "Case timings include collector overhead; not a load benchmark."]}
    try:
        report["environment"] = environment(root)
        asyncio.run(execute(report))
    except KeyboardInterrupt:
        report["error_type"] = "KeyboardInterrupt"
    except Exception as error:
        report["error_type"] = type(error).__name__
    finally:
        report["finished_at"] = datetime.now(timezone.utc).isoformat()
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"RESULT: {report['status']}; cases={len(report['cases'])}; phase={report['phase']}")
    if "error_type" in report:
        print(f"Error type: {report['error_type']}; see phase in report")
    print(f"Report: {args.output.resolve()}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
