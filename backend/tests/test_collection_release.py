"""SNO-27: regression for API 0.2.6 collector; controlled NER/VK/embeddings.

No model downloads, live tokens or real network. Genuine ML integration is a
separate run; these tests establish deterministic orchestration and metadata.
"""
import asyncio
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import httpx
from pydantic import SecretStr

import test_collection as base_tests
from test_collection import (
    FakeClient, FakeEncoder, FakeExtractor, ReplySequence, entity, post,
)
from api.schemas import StartRequest
from core.jobs import CollectionJobStore, CollectionStateConflict
from services import collection
from services.ner import GLINER_ID, MLInferenceError, MLNotAvailable
from services.similarity import best_match
from vk.client import VKAPIError
from vk.models import VKGroup


def http_failure(code, retry_after=None):
    response = httpx.Response(code, request=httpx.Request("GET", "https://controlled.invalid"),
                              headers={"Retry-After": retry_after} if retry_after else {})
    return httpx.HTTPStatusError("controlled HTTP error", request=response.request,
                                 response=response)


class RetryAndSimilarityTests(unittest.TestCase):
    def test_retry_after_never_shortens_cooldown(self):
        for header in (None, "1", "invalid", "-1"):
            with self.subTest(header=header):
                before = datetime.now(timezone.utc)
                deadline = collection.vk_retry_at(http_failure(429, header))
                self.assertGreaterEqual(deadline, before + timedelta(seconds=60))
                self.assertLessEqual(deadline, datetime.now(timezone.utc) + timedelta(seconds=61))

    def test_retry_after_seconds_and_http_date(self):
        before = datetime.now(timezone.utc)
        deadline = collection.vk_retry_at(http_failure(429, "120"))
        self.assertGreaterEqual(deadline, before + timedelta(seconds=120))
        future = (before + timedelta(minutes=5)).replace(microsecond=0)
        self.assertEqual(collection.vk_retry_at(http_failure(
            429, future.strftime("%a, %d %b %Y %H:%M:%S GMT"))), future)

    def test_best_match_and_clipping(self):
        self.assertEqual(best_match([0, 1], {"a": [1, 0], "b": [0, 1]}), ("b", 1))
        self.assertEqual(best_match([-1, 0], {"a": [1, 0]}), ("a", 0))
        self.assertEqual(best_match([1.0000001, 0], {"a": [1, 0]}), ("a", 1))


class MetadataAndComparisonTests(unittest.IsolatedAsyncioTestCase):
    # Reuse setup/assertion helpers without inheriting and repeating old tests.
    run_job = base_tests.CollectionTests.run_job
    assert_completed = base_tests.CollectionTests.assert_completed

    def records(self):
        return self.store.get_records(self.job.collection_id, offset=0, limit=100)[1]

    async def test_search_depth_sources_confidence_and_first_discovery(self):
        result = await self.run_job(
            seeds=[post(1, "Tomsk"), post(2, "Tomsk too")], max_depth=2,
            outputs={"Tomsk": [entity("Tomsk", .7)],
                     "Tomsk too": [entity("Tomsk", .95)], "Omsk": [entity("Omsk", .8)]},
            responses={("newsfeed.search", "Tomsk"): [post(1), post(3, "Omsk")],
                       ("newsfeed.search", "Omsk"): [post(3, "Omsk"), post(4, "new")]})
        self.assert_completed(result, "max_depth", 4, 2)
        records = self.records()
        self.assertEqual([r.depth for r in records], [0, 0, 1, 2])
        self.assertEqual(records[0].origin.kind, "seed_post")
        self.assertEqual(records[2].origin.entity, "Tomsk")
        self.assertEqual(records[2].origin.source_post_ids, ("-1_1", "-1_2"))
        self.assertEqual(records[2].origin.entity_confidence, .95)
        self.assertEqual(records[3].origin.source_post_ids, ("-1_3",))
        self.assertTrue(all(r.similarity is None for r in records))

    async def test_wall_origin_is_not_replaced_by_search(self):
        await self.run_job(
            seeds=[VKGroup(id="12", name="group")], max_depth=1,
            outputs={"Tomsk": [entity()]},
            responses={("wall.get", -12): [post(1, owner=-12)],
                       ("newsfeed.search", "Tomsk"): [post(1, owner=-12), post(2)]})
        wall, found = self.records()
        self.assertEqual((wall.depth, wall.origin.kind, wall.origin.seed_type, wall.origin.seed_id),
                         (0, "seed_wall", "group", "12"))
        self.assertEqual((found.depth, found.origin.kind), (1, "search"))

    async def test_disabled_comparison_does_not_load_encoder(self):
        encoder = FakeEncoder(failure=AssertionError("Encoder must stay unused"))
        await self.run_job(outputs={"Tomsk": [entity()]}, max_depth=1, encoder=encoder,
                           responses={("newsfeed.search", "Tomsk"): [post(2)]})
        self.assertEqual(encoder.calls, [])
        self.assertEqual(self.store.get(self.job.collection_id).rejected_by_similarity_count, 0)

    async def test_seed_vs_source_reference_selection(self):
        for strategy, expected_count, reason in (
            ("seed", 3, "max_depth"), ("source", 2, "no_relevant_records"),
        ):
            with self.subTest(strategy=strategy):
                encoder = FakeEncoder({"Tomsk": [1, 0], "other seed": [0, 1], "candidate": [0, 1]})
                result = await self.run_job(
                    seeds=[post(1), post(2, "other seed")], outputs={"Tomsk": [entity()]},
                    max_depth=1, encoder=encoder,
                    comparison={"strategy": strategy, "threshold": .8},
                    responses={("newsfeed.search", "Tomsk"): [post(3, "candidate")]})
                self.assert_completed(result, reason, expected_count, 1)
                self.assertEqual(result.rejected_by_similarity_count, int(strategy == "source"))
                if strategy == "seed":
                    similarity = self.records()[-1].similarity
                    self.assertEqual((similarity.score, similarity.reference_post_id), (1, "-1_2"))

    async def test_similarity_threshold_endpoints_and_duplicate_candidates(self):
        for threshold, vector, expected_score in ((1, [1, 0], 1), (0, [-1, 0], 0)):
            with self.subTest(threshold=threshold):
                encoder = FakeEncoder({"Tomsk": [1, 0], "candidate": vector})
                result = await self.run_job(
                    outputs={"Tomsk": [entity()]}, max_depth=1, encoder=encoder,
                    comparison={"strategy": "source", "threshold": threshold},
                    responses={("newsfeed.search", "Tomsk"): [post(2, "candidate"),
                                                                post(2, "candidate"), post(3, " ")]})
                self.assert_completed(result, "max_depth", 2, 1)
                self.assertEqual(self.records()[-1].similarity.score, expected_score)
                self.assertEqual(encoder.calls, [["Tomsk"], ["candidate"]])
                self.assertEqual(result.rejected_by_similarity_count, 0)

    async def test_embeddings_cached_across_waves(self):
        encoder = FakeEncoder({"Tomsk": [1, 0], "Omsk": [1, 0], "new": [1, 0]})
        await self.run_job(
            outputs={"Tomsk": [entity()], "Omsk": [entity("Omsk")]}, encoder=encoder,
            comparison={"strategy": "source", "threshold": .5},
            responses={("newsfeed.search", "Tomsk"): [post(2, "Omsk")],
                       ("newsfeed.search", "Omsk"): [post(3, "new")]})
        self.assertEqual([text for call in encoder.calls for text in call], ["Tomsk", "Omsk", "new"])

    async def test_similarity_failure_preserves_initial_records(self):
        for failure, code in ((MLNotAvailable("offline dependency"), "ML_NOT_AVAILABLE"),
                              (MLInferenceError("controlled inference failure"), "ML_ERROR")):
            with self.subTest(code=code):
                result = await self.run_job(
                    outputs={"Tomsk": [entity()]}, encoder=FakeEncoder(failure=failure),
                    comparison={"strategy": "seed", "threshold": .5},
                    responses={("newsfeed.search", "Tomsk"): [post(2)]})
                self.assertEqual((result.status, result.error.code, result.records_count),
                                 ("failed", code, 1))


class ObservedStore(CollectionJobStore):
    def __init__(self):
        super().__init__()
        self.pauses = asyncio.Queue()

    def pause_for_vk(self, collection_id, pause):
        super().pause_for_vk(collection_id, pause)
        self.pauses.put_nowait(self.get(collection_id))


class VKRecoveryTests(unittest.IsolatedAsyncioTestCase):
    def launch(self, replies):
        self.store = ObservedStore()
        self.job = self.store.create(vk_requests_count=3)
        self.client = FakeClient({("newsfeed.search", "Tomsk"): ReplySequence(*replies)})
        request = StartRequest.model_validate({
            "token": "test-only-token", "seeds": [{"type": "post", "id": "-1_1"}],
            "rules": {"models": {GLINER_ID: {"labels": ["city"]}}, "threshold": .5, "max_depth": 1},
        })
        self.worker = asyncio.create_task(collection.run_collection(
            self.job.collection_id, [post()], 3, request, store=self.store,
            client_factory=lambda token: self.client, extractor=FakeExtractor({"Tomsk": [entity()]})))
        self.addAsyncCleanup(self.cleanup_worker, self.worker)

    async def cleanup_worker(self, worker):
        if not worker.done():
            worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)

    async def paused(self, reason):
        state = await asyncio.wait_for(self.store.pauses.get(), 5)
        self.assertEqual((state.status, state.pause.reason, state.records_count), ("paused", reason, 1))
        self.assertIsNone(state.error)
        self.assertIsNone(state.finished_at)
        self.assertEqual(self.store.get_records(self.job.collection_id, offset=0, limit=10)[0], 1)
        return state

    async def finished(self, status="completed", reason="max_depth", attempts=2):
        await asyncio.wait_for(self.worker, 5)
        result = self.store.get(self.job.collection_id)
        self.assertEqual((result.status, result.stop_reason), (status, reason))
        self.assertEqual(result.vk_requests_count, 3 + attempts)
        self.assertEqual(len(self.client.calls), attempts)
        self.assertTrue(self.client.closed)
        self.assertIsNotNone(result.finished_at)
        self.assertIsNone(result.pause)
        self.assertNotIn("test-only-token", result.model_dump_json())
        self.assertNotIn("replacement-only-token", result.model_dump_json())
        return result

    async def test_network_and_server_error_resume_repeats_same_query(self):
        for failure in (httpx.ConnectError("offline"), http_failure(503)):
            with self.subTest(error=type(failure).__name__):
                self.launch([failure, [post(2)]])
                before = await self.paused("vk_retry_required")
                self.store.control(self.job.collection_id, "resume")
                result = await self.finished()
                self.assertEqual(result.started_at, before.started_at)
                self.assertEqual(result.records_count, 2)
                self.assertEqual(self.client.calls[0], self.client.calls[1])

    async def test_auth_waits_for_replacement_and_retries_same_query(self):
        for failure in (VKAPIError(5, "invalid token"), http_failure(401)):
            with self.subTest(error=type(failure).__name__):
                self.launch([failure, [post(2)]])
                before = await self.paused("vk_token_required")
                with self.assertRaises(CollectionStateConflict):
                    self.store.control(self.job.collection_id, "resume")
                self.store.replace_token(self.job.collection_id, SecretStr("replacement-only-token"), before.pause)
                result = await self.finished()
                self.assertEqual(self.client.tokens, ["replacement-only-token"])
                self.assertEqual(result.started_at, before.started_at)
                self.assertEqual(self.client.calls[0], self.client.calls[1])

    async def test_rate_limit_automatically_retries(self):
        for failure in (VKAPIError(6, "quota"), http_failure(429, "1")):
            with self.subTest(error=type(failure).__name__):
                # Shorten only timer policy, retain the actual store checkpoint/timed wait.
                with patch.object(collection, "vk_retry_at", side_effect=lambda error:
                                  datetime.now(timezone.utc) + timedelta(seconds=.1)):
                    self.launch([failure, [post(2)]])
                    await self.paused("vk_rate_limit")
                    with self.assertRaises(CollectionStateConflict):
                        self.store.control(self.job.collection_id, "resume")
                    result = await self.finished()
                    self.assertEqual(result.records_count, 2)

    async def test_rate_limit_retry_budget_is_bounded(self):
        with patch.object(collection, "vk_retry_at", side_effect=lambda error:
                          datetime.now(timezone.utc) - timedelta(seconds=1)):
            self.launch([VKAPIError(6, "quota") for _ in range(4)])
            result = await self.finished("failed", None, attempts=4)
            self.assertEqual((result.error.code, result.records_count), ("VK_ERROR", 1))
            self.assertEqual(self.store.pauses.qsize(), 3)

    async def test_stop_from_each_system_pause_preserves_records(self):
        for failure, reason in ((httpx.ConnectError("offline"), "vk_retry_required"),
                                (VKAPIError(5, "auth"), "vk_token_required"),
                                (VKAPIError(6, "quota"), "vk_rate_limit")):
            with self.subTest(reason=reason):
                self.launch([failure])
                await self.paused(reason)
                self.store.control(self.job.collection_id, "stop")
                result = await self.finished("stopped", "user_stopped", attempts=1)
                self.assertEqual(result.records_count, 1)
                self.assertIsNone(result.error)

    async def test_stale_token_replacement_after_stop_is_rejected(self):
        self.launch([VKAPIError(5, "auth")])
        before = await self.paused("vk_token_required")
        self.store.control(self.job.collection_id, "stop")
        with self.assertRaises(CollectionStateConflict):
            self.store.replace_token(self.job.collection_id, SecretStr("replacement-only-token"), before.pause)
        await self.finished("stopped", "user_stopped", attempts=1)
        self.assertEqual(self.client.tokens, [])


if __name__ == "__main__":
    unittest.main()
