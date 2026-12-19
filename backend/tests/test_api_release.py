"""SNO-16: API 0.2.6 token replacement, system pauses and record metadata.

Real ASGI app, store, VK token validation and HTTP parser. Only VK transport
is controlled; no live keys or models. Background worker covered by SNO-27.
"""
import asyncio
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import unittest
from unittest.mock import patch

import test_api_regression as regression
import test_collection_controls_api as controls
from api import collection_routes
from core.jobs import CollectionPause, PostSimilarity, SearchOrigin, SeedWallOrigin
from vk.models import VKPost


class ReleaseAPITests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = regression.APIRegressionTests.asyncSetUp
    asyncTearDown = regression.APIRegressionTests.asyncTearDown
    factory = regression.APIRegressionTests.factory
    handle_vk = regression.APIRegressionTests.handle_vk
    post = regression.APIRegressionTests.post
    create_state = controls.CollectionControlAPITests.create_state

    def system_pause(self, reason):
        cid = self.create_state("running")
        retry_at = datetime.now(timezone.utc) + timedelta(minutes=5) if reason == "vk_rate_limit" else None
        self.store.pause_for_vk(cid, CollectionPause(reason=reason, retry_at=retry_at))
        return cid

    async def replace(self, cid, body=None):
        return await self.client.post(f"/collection/{cid}/token",
                                      json={"token": regression.TOKEN} if body is None else body)

    async def test_system_pause_resume_pause_stop_matrix(self):
        for reason in ("vk_retry_required", "vk_token_required", "vk_rate_limit"):
            for command in ("pause", "resume", "stop"):
                with self.subTest(reason=reason, command=command):
                    cid = self.system_pause(reason)
                    before = self.store.get(cid).model_dump(mode="json")
                    records = self.store.get_records(cid, offset=0, limit=100)
                    response = await self.client.post(f"/collection/{cid}/{command}")
                    if command == "resume" and reason != "vk_retry_required":
                        self.assertEqual(response.status_code, 409)
                        self.assertEqual(response.json()["error"]["code"], "COLLECTION_STATE_CONFLICT")
                        self.assertEqual(self.store.get(cid).model_dump(mode="json"), before)
                    else:
                        status = {"pause": "paused", "resume": "running", "stop": "stopping"}[command]
                        expected = {**before, "status": status, "pause": before["pause"] if command == "pause" else None}
                        self.assertEqual(response.status_code, 200)
                        self.assertEqual(response.json(), expected)
                    self.assertEqual(self.store.get_records(cid, offset=0, limit=100), records)
        self.assertEqual(self.clients, [])

    async def test_token_replacement_accepts_user_and_service_and_preserves_job(self):
        for mode in ("user", "service"):
            with self.subTest(mode=mode):
                self.mode = mode
                cid = self.system_pause("vk_token_required")
                before = self.store.get(cid).model_dump(mode="json")
                records = self.store.get_records(cid, offset=0, limit=100)
                response = await self.replace(cid)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), {**before, "status": "running", "pause": None})
                self.assertNotIn(regression.TOKEN, response.text)
                self.assertEqual(self.store.get_records(cid, offset=0, limit=100), records)
                progress = await self.client.get(f"/collection/{cid}/progress")
                self.assertEqual(progress.json(), response.json())
                pending = self.store.take_replacement_token(cid)
                self.assertEqual(pending.get_secret_value(), regression.TOKEN)
                self.assertIsNone(self.store.take_replacement_token(cid))
                # Checking the replacement key does not increment the job's VK counter.
                self.assertEqual(progress.json()["vk_requests_count"], before["vk_requests_count"])
                repeated = await self.replace(cid)
                self.assertEqual(repeated.status_code, 409)
                self.assertEqual(repeated.json()["error"]["code"], "COLLECTION_STATE_CONFLICT")

    async def test_token_unknown_job_and_wrong_states_do_not_contact_vk(self):
        response = await self.replace("missing")
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json()["error"]["code"], "COLLECTION_NOT_FOUND")
        for state in ("queued", "running", "paused", "stopping", "stopped", "completed", "failed"):
            with self.subTest(state=state):
                cid = self.create_state(state)
                before = self.store.get(cid)
                response = await self.replace(cid)
                self.assertEqual(response.status_code, 409)
                self.assertEqual(response.json()["error"]["code"], "COLLECTION_STATE_CONFLICT")
                self.assertEqual(self.store.get(cid), before)
        for reason in ("vk_retry_required", "vk_rate_limit"):
            with self.subTest(reason=reason):
                cid = self.system_pause(reason)
                response = await self.replace(cid)
                self.assertEqual(response.status_code, 409)
        self.assertEqual(self.clients, [])

    async def test_token_replacement_validation_errors_preserve_pause_and_redact_secret(self):
        bodies = ({}, {"token": ""}, {"token": " "}, {"token": None}, {"token": 17},
                  {"token": regression.TOKEN, "extra": regression.TOKEN})
        cid = self.system_pause("vk_token_required")
        before = self.store.get(cid)
        for body in bodies:
            with self.subTest(body_keys=list(body)):
                response = await self.replace(cid, body)
                self.assertEqual(response.status_code, 422)
                self.assertEqual(response.json()["error"]["code"], "VALIDATION_ERROR")
                self.assertNotIn(regression.TOKEN, response.text)
                self.assertEqual(self.store.get(cid), before)
        response = await self.client.get(f"/collection/{cid}/token")
        self.assertEqual(response.status_code, 405)
        self.assertEqual(self.clients, [])

    async def test_token_vk_errors_leave_same_pause_and_no_pending_secret(self):
        for mode, status, code in (
            ("code:5", 401, "INVALID_TOKEN"), ("community", 403, "UNSUPPORTED_TOKEN_TYPE"),
            ("code:6", 429, "VK_QUOTA_EXCEEDED"), ("code:9", 429, "VK_QUOTA_EXCEEDED"),
            ("code:29", 429, "VK_QUOTA_EXCEEDED"), ("http:429", 429, "VK_QUOTA_EXCEEDED"),
            ("code:15", 502, "VK_UNAVAILABLE"), ("http:500", 502, "VK_UNAVAILABLE"),
            ("offline", 502, "VK_UNAVAILABLE"), ("timeout", 502, "VK_UNAVAILABLE"),
            ("malformed", 502, "VK_UNAVAILABLE"),
        ):
            with self.subTest(mode=mode):
                self.mode = mode
                cid = self.system_pause("vk_token_required")
                before = self.store.get(cid)
                records = self.store.get_records(cid, offset=0, limit=100)
                with self.assertLogs("snowball", level="INFO") as captured:
                    response = await self.replace(cid)
                self.assertEqual(response.status_code, status)
                self.assertEqual(response.json()["error"]["code"], code)
                self.assertNotIn(regression.TOKEN, response.text)
                self.assertNotIn(regression.TOKEN, "\n".join(captured.output))
                self.assertEqual(self.store.get(cid), before)
                self.assertEqual(self.store.get_records(cid, offset=0, limit=100), records)
                self.assertIsNone(self.store.take_replacement_token(cid))

    async def test_stop_during_async_token_validation_rejects_stale_result(self):
        cid = self.system_pause("vk_token_required")
        entered, release = asyncio.Event(), asyncio.Event()
        original = collection_routes.validate_token

        async def held_validation(token):
            value = await original(token)
            entered.set()
            await release.wait()
            return value

        async def cleanup(task):
            release.set()
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)

        with patch.object(collection_routes, "validate_token", held_validation):
            task = asyncio.create_task(self.replace(cid))
            self.addAsyncCleanup(cleanup, task)
            await asyncio.wait_for(entered.wait(), 5)
            stopped = await self.client.post(f"/collection/{cid}/stop")
            self.assertEqual(stopped.status_code, 200)
            release.set()
            response = await asyncio.wait_for(task, 5)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["error"]["code"], "COLLECTION_STATE_CONFLICT")
        self.assertEqual(self.store.get(cid).status, "stopping")
        self.assertIsNone(self.store.take_replacement_token(cid))
        self.assertNotIn(regression.TOKEN, response.text)

    async def test_replacing_one_job_token_does_not_change_another(self):
        first = self.system_pause("vk_token_required")
        second = self.system_pause("vk_token_required")
        snapshot = self.store.get(second)
        response = await self.replace(first)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.store.get(second), snapshot)
        self.assertIsNone(self.store.take_replacement_token(second))

    async def test_comparison_settings_are_accepted_and_forwarded(self):
        for strategy in ("seed", "source"):
            for threshold in (0, 1):
                with self.subTest(strategy=strategy, threshold=threshold):
                    payload = deepcopy(regression.BASE)
                    payload["rules"]["comparison"] = {"strategy": strategy, "threshold": threshold}
                    response = await self.post("/collection/start", payload)
                    self.assertEqual(response.status_code, 202)
                    actual = self.runner.call_args.args[3].rules.comparison
                    self.assertEqual((actual.strategy, actual.threshold), (strategy, threshold))
        for explicit_null in (False, True):
            with self.subTest(explicit_null=explicit_null):
                payload = deepcopy(regression.BASE)
                if explicit_null:
                    payload["rules"]["comparison"] = None
                response = await self.post("/collection/start", payload)
                self.assertEqual(response.status_code, 202)
                self.assertIsNone(self.runner.call_args.args[3].rules.comparison)

    async def test_invalid_comparison_is_rejected_before_vk(self):
        values = [{}, {"strategy": "unknown", "threshold": .5},
                  {"strategy": "seed"}, {"threshold": .5},
                  {"strategy": "source", "threshold": -1},
                  {"strategy": "source", "threshold": 1.1},
                  {"strategy": "source", "threshold": "bad"},
                  {"strategy": "source", "threshold": None},
                  {"strategy": "source", "threshold": .5, "extra": 1}, []]
        for value in values:
            with self.subTest(comparison=value):
                payload = deepcopy(regression.BASE)
                payload["rules"]["comparison"] = value
                response = await self.post("/collection/start", payload)
                self.assertEqual(response.status_code, 422)
                self.assertEqual(response.json()["error"]["code"], "VALIDATION_ERROR")
                self.assertNotIn(regression.TOKEN, response.text)
        self.assertEqual(self.clients, [])
        self.runner.assert_not_awaited()

    async def test_records_serialize_depth_origin_similarity_and_keep_first_discovery(self):
        cid = self.create_state("running")
        wall = VKPost(id="-12_2", owner_id=-12, text="wall", date=2)
        found = VKPost(id="-12_3", owner_id=-12, text="search", date=3)
        self.store.add_records(cid, [wall], limit=5000, depth=0,
                               origin=SeedWallOrigin(kind="seed_wall", seed_type="group", seed_id="12"))
        self.store.add_records(cid, [found], limit=5000, depth=2,
                               origin=SearchOrigin(kind="search", entity="Томск", entity_confidence=.9,
                                                   source_post_ids=("-1_1", "-12_2")),
                               similarities={found.id: PostSimilarity(score=.8, reference_post_id="-1_1")})
        self.store.add_records(cid, [found], limit=5000, depth=3)
        response = await self.client.get(f"/collection/{cid}/records?offset=1&limit=2")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual((body["total"], body["offset"], body["limit"]), (3, 1, 2))
        self.assertEqual(body["items"][0]["origin"], {"kind": "seed_wall", "seed_type": "group", "seed_id": "12"})
        record = body["items"][1]
        self.assertEqual((record["id"], record["depth"]), ("-12_3", 2))
        self.assertEqual(record["origin"], {"kind": "search", "entity": "Томск",
                                         "entity_confidence": .9, "source_post_ids": ["-1_1", "-12_2"]})
        self.assertEqual(record["similarity"], {"score": .8, "reference_post_id": "-1_1"})
        self.assertIsNone(body["items"][0]["similarity"])

    async def test_no_relevant_records_reason_and_rejection_counter_are_exposed(self):
        cid = self.create_state("running")
        self.store.update_counts(cid, records_count=1, expansion_level=1, selected_entities_count=1,
                                 vk_requests_count=5, rejected_by_similarity_count=2)
        self.store.finish(cid, stop_reason="no_relevant_records")
        response = await self.client.get(f"/collection/{cid}/progress")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual((body["status"], body["stop_reason"], body["rejected_by_similarity_count"]),
                         ("completed", "no_relevant_records", 2))
        self.assertIsNone(body["pause"])
        self.assertIsNone(body["error"])


if __name__ == "__main__":
    unittest.main()
