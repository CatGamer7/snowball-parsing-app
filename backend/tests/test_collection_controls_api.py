"""SNO-16: real ASGI routes/store, controlled job states; no network or NER."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api import collection_routes
from core.jobs import CollectionFailure, CollectionJobStore
from main import app
from vk.models import VKPost


class CollectionControlAPITests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.store = CollectionJobStore()
        self.patch = patch.object(collection_routes, "job_store", self.store)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)

    def create_state(self, state):
        job = self.store.create(vk_requests_count=3)
        cid = job.collection_id
        if state != "queued":
            self.store.start(cid)
            self.store.add_records(cid, [VKPost(id="-1_1", owner_id=-1, date=1, text="saved")], limit=5000)
            self.store.update_counts(cid, records_count=1, expansion_level=1,
                                     selected_entities_count=2, vk_requests_count=5)
        if state == "paused":
            self.store.control(cid, "pause")
        elif state in {"stopping", "stopped"}:
            self.store.control(cid, "stop")
            if state == "stopped":
                self.store.finish(cid)
        elif state == "completed":
            self.store.finish(cid, stop_reason="max_depth")
        elif state == "failed":
            self.store.finish(cid, CollectionFailure(code="ML_ERROR", message="controlled failure"))
        return cid

    async def assert_matrix(self, command, allowed):
        # Expected transitions come from the published contract, not CONTROL_TRANSITIONS.
        for state in ("queued", "running", "paused", "stopping", "stopped", "completed", "failed"):
            with self.subTest(command=command, state=state):
                cid = self.create_state(state)
                before = self.store.get(cid).model_dump(mode="json")
                records_before = self.store.get_records(cid, offset=0, limit=100)
                response = await self.client.post(f"/collection/{cid}/{command}")
                if state not in allowed:
                    self.assertEqual(response.status_code, 409)
                    self.assertEqual(response.json()["error"]["code"], "COLLECTION_STATE_CONFLICT")
                    self.assertEqual(self.store.get(cid).model_dump(mode="json"), before)
                else:
                    self.assertEqual(response.status_code, 200)
                    expected = {**before, "status": allowed[state]}
                    self.assertEqual(response.json(), expected)
                    progress = await self.client.get(f"/collection/{cid}/progress")
                    self.assertEqual(progress.json(), expected)
                self.assertEqual(self.store.get_records(cid, offset=0, limit=100), records_before)

    async def test_pause_state_matrix(self):
        await self.assert_matrix("pause", {"running": "paused", "paused": "paused"})

    async def test_resume_state_matrix(self):
        await self.assert_matrix("resume", {"paused": "running", "running": "running"})

    async def test_stop_state_matrix(self):
        await self.assert_matrix("stop", {"queued": "stopping", "running": "stopping",
                                          "paused": "stopping", "stopping": "stopping", "stopped": "stopped"})

    async def test_unknown_job_all_commands(self):
        for command in ("pause", "resume", "stop"):
            with self.subTest(command=command):
                response = await self.client.post(f"/collection/not-existing/{command}")
                self.assertEqual(response.status_code, 404)
                self.assertEqual(response.json()["error"]["code"], "COLLECTION_NOT_FOUND")

    async def test_commands_require_post(self):
        cid = self.create_state("running")
        for command in ("pause", "resume", "stop"):
            with self.subTest(command=command):
                response = await self.client.get(f"/collection/{cid}/{command}")
                self.assertEqual(response.status_code, 405)
        self.assertEqual(self.store.get(cid).status, "running")

    async def test_pause_resume_preserves_identity_dates_counts_and_records(self):
        cid = self.create_state("running")
        before = self.store.get(cid).model_dump(mode="json")
        for command, state in (("pause", "paused"), ("pause", "paused"),
                                ("resume", "running"), ("resume", "running")):
            response = await self.client.post(f"/collection/{cid}/{command}")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json(), {**before, "status": state})
            records = await self.client.get(f"/collection/{cid}/records")
            self.assertEqual(records.json()["items"][0]["text"], "saved")

    async def test_records_remain_available_while_paused_stopping_and_stopped(self):
        for state in ("paused", "stopping", "stopped"):
            with self.subTest(state=state):
                cid = self.create_state(state)
                response = await self.client.get(f"/collection/{cid}/records")
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["total"], 1)
                self.assertEqual(response.json()["items"][0]["id"], "-1_1")
                progress = await self.client.get(f"/collection/{cid}/progress")
                self.assertEqual(progress.json()["status"], state)
                self.assertEqual(progress.json()["stop_reason"], "user_stopped" if state == "stopped" else None)

    async def test_command_changes_only_target_job(self):
        first, second = self.create_state("running"), self.create_state("running")
        snapshot = self.store.get(second)
        response = await self.client.post(f"/collection/{first}/pause")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.store.get(first).status, "paused")
        self.assertEqual(self.store.get(second), snapshot)


if __name__ == "__main__":
    unittest.main()
