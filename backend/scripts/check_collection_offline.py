"""SNO-27: run isolated collector regression and save an auditable JSON summary."""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.metadata
import json
from pathlib import Path
import platform
import subprocess
import sys
import time
import unittest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    tests = root / "backend" / "tests"
    sys.path.insert(0, str(root / "backend"))
    sys.path.insert(0, str(tests))
    paths = [
        "backend/services/collection.py", "backend/services/similarity.py",
        "backend/core/jobs.py", "backend/api/schemas.py", "backend/vk/client.py",
        "backend/vk/source.py", "backend/tests/test_collection.py",
        "backend/tests/test_collection_release.py", "backend/scripts/check_collection_offline.py",
        "openapi.yaml",
    ]

    def revision(*arguments):
        result = subprocess.run(["git", "-C", str(root), "rev-parse", *arguments],
                                capture_output=True, text=True, check=False)
        return result.stdout.strip() if result.returncode == 0 else None

    class RecordedResult(unittest.TextTestResult):
        def __init__(self, *arguments):
            super().__init__(*arguments)
            self.method_ids = []
            self.subtests = 0

        def startTest(self, test):
            self.method_ids.append(test.id())
            super().startTest(test)

        def addSubTest(self, test, subtest, err):
            self.subtests += 1
            super().addSubTest(test, subtest, err)

    # Exact module names avoid collecting unrelated API suites or generated scripts.
    suite = unittest.TestSuite()
    for name in ("test_collection", "test_collection_release"):
        suite.addTests(unittest.defaultTestLoader.loadTestsFromName(name))
    started = datetime.now(timezone.utc).isoformat()
    begin = time.perf_counter()
    result = unittest.TextTestRunner(verbosity=2, resultclass=RecordedResult).run(suite)
    elapsed = time.perf_counter() - begin
    passed = (result.wasSuccessful() and not result.skipped and not result.expectedFailures
              and result.testsRun == 38 and len(set(result.method_ids)) == 38)
    report = {
        "created_at": started,
        "finished_at": datetime.now(timezone.utc).isoformat(),
        "status": "passed" if passed else "failed",
        "mode": "isolated collector regression; controlled VK, NER and similarity embeddings; no live ML",
        "environment": {
            "git_head": revision("HEAD"),
            "merge_head": revision("-q", "--verify", "MERGE_HEAD"),
            "python": platform.python_version(),
            "versions": {name: importlib.metadata.version(name) for name in ("httpx", "pydantic")},
            "source_sha256": {p: hashlib.sha256((root / p).read_bytes()).hexdigest() for p in paths},
        },
        "methods_run": result.testsRun,
        "expected_methods": 38,
        "subtest_variants": result.subtests,
        "method_ids": result.method_ids,
        "failures": [test.id() for test, _ in result.failures],
        "errors": [test.id() for test, _ in result.errors],
        "skipped": [{"method": test.id(), "reason": reason} for test, reason in result.skipped],
        "expected_failures": [test.id() for test, _ in result.expectedFailures],
        "unexpected_successes": [test.id() for test in result.unexpectedSuccesses],
        "wall_seconds": round(elapsed, 3),
        "notes": [
            "Rate-limit wait shortened only in timer tests; production cooldown checked separately.",
            "Recovery calls real store/collector methods; replacement-token HTTP endpoint belongs to SNO-16.",
            "Synthetic embeddings check filtering logic; no claim about real-model retrieval quality.",
        ],
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"RESULT: {report['status']}; methods={result.testsRun}; subtests={result.subtests}")
    print(f"Report: {args.output.resolve()}")
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
