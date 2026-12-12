"""Run SNO-16 ASGI tests and save machine-readable results; no real VK token."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import logging
from pathlib import Path
import platform
import subprocess
import sys
import time
import unittest


class RecordingResult(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.methods = []
        self.variants = []

    def addSuccess(self, test):
        super().addSuccess(test)
        self.methods.append({"id": test.id(), "status": "passed"})

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.methods.append({"id": test.id(), "status": "failed"})

    def addError(self, test, err):
        super().addError(test, err)
        self.methods.append({"id": test.id(), "status": "error"})

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self.methods.append({"id": test.id(), "status": "skipped", "reason": reason})

    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self.methods.append({"id": test.id(), "status": "known_defect", "issue": "STA-17/string"})

    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self.methods.append({"id": test.id(), "status": "unexpected_success_requires_review"})

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        self.variants.append({"id": subtest.id(), "status": "passed" if err is None else "failed"})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    backend = Path(__file__).resolve().parents[1]
    root = backend.parent
    sys.path.insert(0, str(backend))
    suite = unittest.defaultTestLoader.discover(str(backend / "tests"), pattern="test_*.py")
    logging.getLogger().setLevel(logging.WARNING)
    started = time.perf_counter()
    result = unittest.TextTestRunner(verbosity=2, resultclass=RecordingResult).run(suite)
    elapsed = time.perf_counter() - started

    def revision(*parameters):
        reply = subprocess.run(["git", "-C", str(root), "rev-parse", *parameters],
                               capture_output=True, text=True, check=False)
        return reply.stdout.strip() if reply.returncode == 0 else None

    paths = ["backend/api/collection_routes.py", "backend/api/schemas.py", "backend/api/vk_routes.py",
             "backend/api/errors.py", "backend/core/jobs.py", "backend/services/collection.py",
             "backend/vk/client.py", "openapi.yaml", "backend/tests/test_api_regression.py",
             "backend/tests/test_collection_controls_api.py", "backend/tests/test_collection_api.py",
             "backend/tests/test_api_release.py", "backend/services/similarity.py",
             "backend/scripts/check_api_offline.py"]
    status = "failed" if not result.wasSuccessful() else (
        "passed_with_known_defect" if result.expectedFailures else "passed")
    report = {
        "created_at": datetime.now(timezone.utc).isoformat(), "python": platform.python_version(),
        "git_head": revision("HEAD"), "merge_head": revision("-q", "--verify", "MERGE_HEAD"),
        "source_sha256": {path: hashlib.sha256((root / path).read_bytes()).hexdigest() for path in paths},
        "mode": "real ASGI app and VK parser; controlled VK HTTP; no real NER or live VK",
        "status": status, "wall_seconds": round(elapsed, 3),
        "summary": {"test_methods_run": result.testsRun, "failures": len(result.failures),
                    "errors": len(result.errors), "skipped": len(result.skipped),
                    "known_defects": len(result.expectedFailures),
                    "unexpected_successes": len(result.unexpectedSuccesses)},
        "test_methods": result.methods, "subtest_variants": result.variants,
        "note": "Methods and subtests are separate counts. A known_defect is NOT a passed contract check.",
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"RESULT: {status}; methods={result.testsRun}; known_defects={len(result.expectedFailures)}")
    print(f"Report: {args.output.resolve()}")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
