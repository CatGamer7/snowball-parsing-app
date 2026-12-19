"""SNO-16: ASGI API + actual VK client/parser, controlled VK HTTP responses.

No live token, internet or GLiNER needed. A known strict-threshold defect remains
an expected failure until the backend contract is fixed or explicitly changed.
"""
from copy import deepcopy
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch
from urllib.parse import parse_qs

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api import collection_routes, vk_routes
from core.jobs import CollectionJobStore
from main import app
from scripts.check_api_validation import CASES, start_cases
from services import collection
from services.ner import GLINER_ID
from vk import client as vk_client_module
from vk.client import API_URL, VKClient

TOKEN = "sno16-controlled-secret-not-a-real-vk-key"
WIKI_ID = "Babelscape/wikineural-multilingual-ner"
BASE = {"token": TOKEN, "seeds": [{"type": "post", "id": "-1_1"}],
        "rules": {"models": {GLINER_ID: {"labels": ["city"]}}, "threshold": .5, "max_depth": 2}}


class TransportVKClient(VKClient):
    """Keep production call()/throttling/error parsing, replace HTTP transport."""
    def __init__(self, token, handler, **kwargs):
        super().__init__(token, **kwargs)
        self.handler, self.test_token, self.closed = handler, token, False

    async def __aenter__(self):
        await self._http.aclose()
        self._http = httpx.AsyncClient(base_url=API_URL,
                                      headers={"Authorization": f"Bearer {self.test_token}"},
                                      transport=httpx.MockTransport(self.handler))
        return self

    async def close(self):
        await super().close()
        self.closed = True


class APIRegressionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.store = CollectionJobStore()
        self.mode = "service"
        self.seed_text = " "
        self.clients, self.calls = [], []
        self.runner = AsyncMock(wraps=collection.run_collection)
        for target, attribute, value in (
            (collection_routes, "job_store", self.store),
            (collection, "job_store", self.store),
            (collection_routes, "VKClient", self.factory),
            (vk_routes, "VKClient", self.factory),
            (collection, "VKClient", self.factory),
            (collection_routes, "run_collection", self.runner),
            (vk_client_module, "MIN_INTERVAL", 0),
        ):
            current = patch.object(target, attribute, value)
            current.start()
            self.addCleanup(current.stop)
        guard = patch.object(collection.ner_extractor, "extract", side_effect=AssertionError("Unexpected NER call"))
        guard.start()
        self.addCleanup(guard.stop)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)

    async def asyncTearDown(self):
        self.assertTrue(all(client.closed for client in self.clients), "VK client leaked")

    def factory(self, token, **kwargs):
        client = TransportVKClient(token, self.handle_vk, **kwargs)
        self.clients.append(client)
        return client

    def handle_vk(self, request):
        method = request.url.path.rsplit("/", 1)[-1]
        params = {key: values[0] for key, values in parse_qs(request.content.decode()).items()}
        self.calls.append((method, params))

        def error(code):
            return httpx.Response(200, json={"error": {"error_code": code, "error_msg": f"VK diagnostic {TOKEN}"}})

        if request.headers["Authorization"] == "Bearer vk1.a.wrong":
            return error(5)
        if self.mode.startswith("code:"):
            return error(int(self.mode.split(":")[1]))
        if self.mode.startswith("http:"):
            return httpx.Response(int(self.mode.split(":")[1]), text=TOKEN)
        if self.mode == "timeout":
            raise httpx.ReadTimeout(TOKEN, request=request)
        if self.mode == "offline":
            raise httpx.ConnectError(TOKEN, request=request)
        if self.mode == "malformed":
            return httpx.Response(200, text="not-json " + TOKEN)
        if method == "account.getProfileInfo":
            if self.mode == "community":
                return error(27)
            if self.mode != "user":
                return error(28)
            payload = {"first_name": "Test", "last_name": "User"}
        elif method == "groups.getTokenPermissions":
            payload = {"mask": 1}
        elif method == "users.get":
            payload = [{"id": 1, "first_name": "Test", "last_name": "User"}]
        elif method == "groups.getById":
            payload = {"groups": [] if self.mode == "missing-seed" else [{"id": 1, "name": "Group"}]}
        elif method == "wall.getById":
            payload = [{"id": 1, "owner_id": -1, "text": self.seed_text, "date": 1}]
        elif method == "wall.get":
            payload = {"items": [{"id": 1, "owner_id": int(params["owner_id"]), "text": self.seed_text, "date": 1}]}
        else:
            raise AssertionError("Unexpected VK method: " + method)
        return httpx.Response(200, json={"response": payload})

    async def post(self, path, body=None):
        return await self.client.post(path, json=deepcopy(BASE) if body is None else body)

    async def test_user_and_service_token_responses(self):
        for mode in ("user", "service"):
            with self.subTest(mode=mode):
                self.mode = mode
                response = await self.post("/vk/validate", {"token": TOKEN})
                self.assertEqual(response.status_code, 200)
                self.assertTrue(response.json()["valid"])
                self.assertEqual(response.json()["token_type"], mode)
                if mode == "user":
                    self.assertEqual(response.json()["user"], {"id": 1, "name": "Test User"})
                else:
                    self.assertNotIn("user", response.json())

    async def test_community_token_rejected_at_validate_and_start(self):
        self.mode = "community"
        for path, body in (("/vk/validate", {"token": TOKEN}), ("/collection/start", BASE)):
            with self.subTest(path=path):
                response = await self.post(path, body)
                self.assertEqual(response.status_code, 403)
                self.assertEqual(response.json()["error"]["code"], "UNSUPPORTED_TOKEN_TYPE")
        self.runner.assert_not_awaited()

    async def test_vk_api_errors_map_to_http_codes(self):
        for code, status, expected in ((5, 401, "INVALID_TOKEN"), (6, 429, "VK_QUOTA_EXCEEDED"),
                                       (9, 429, "VK_QUOTA_EXCEEDED"), (29, 429, "VK_QUOTA_EXCEEDED"),
                                       (15, 502, "VK_UNAVAILABLE")):
            self.mode = f"code:{code}"
            for path, body in (("/vk/validate", {"token": TOKEN}), ("/collection/start", BASE)):
                with self.subTest(code=code, path=path):
                    response = await self.post(path, body)
                    self.assertEqual(response.status_code, status)
                    self.assertEqual(response.json()["error"]["code"], expected)
                    self.assertNotIn(TOKEN, response.text)
        self.runner.assert_not_awaited()

    async def test_http_network_timeout_and_malformed_vk_errors(self):
        for mode, status, code in (("http:429", 429, "VK_QUOTA_EXCEEDED"),
                                   ("http:500", 502, "VK_UNAVAILABLE"),
                                   ("offline", 502, "VK_UNAVAILABLE"),
                                   ("timeout", 502, "VK_UNAVAILABLE"),
                                   ("malformed", 502, "VK_UNAVAILABLE")):
            self.mode = mode
            for path, body in (("/vk/validate", {"token": TOKEN}), ("/collection/start", BASE)):
                with self.subTest(mode=mode, path=path):
                    response = await self.post(path, body)
                    self.assertEqual(response.status_code, status)
                    self.assertEqual(response.json()["error"]["code"], code)
                    self.assertNotIn(TOKEN, response.text)

    async def test_diagnostic_logs_and_responses_redact_synthetic_secret(self):
        for mode in ("service", "code:5", "http:500", "offline", "malformed"):
            self.mode = mode
            for path, body in (("/vk/validate", {"token": TOKEN}), ("/collection/start", BASE)):
                with self.subTest(mode=mode, path=path), self.assertLogs("snowball", level="INFO") as captured:
                    response = await self.post(path, body)
                self.assertNotIn(TOKEN, "\n".join(captured.output))
                self.assertNotIn(TOKEN, response.text)

    async def test_catalog_needs_no_vk_network(self):
        self.mode = "offline"
        response = await self.client.get("/collection/models")
        self.assertEqual(response.status_code, 200)
        self.assertEqual({model["id"] for model in response.json()}, {GLINER_ID, WIKI_ID})
        self.assertEqual(self.clients, [])

    async def test_validation_errors_never_echo_the_input_secret(self):
        invalid_start = deepcopy(BASE)
        invalid_start["rules"]["threshold"] = -1
        for path, payload in (("/vk/validate", {"token": TOKEN, "extra": TOKEN}),
                               ("/collection/start", invalid_start)):
            with self.subTest(path=path), self.assertLogs("snowball", level="INFO") as captured:
                response = await self.post(path, payload)
            self.assertEqual(response.status_code, 422)
            self.assertEqual(response.json()["error"]["code"], "VALIDATION_ERROR")
            self.assertNotIn(TOKEN, response.text)
            self.assertNotIn(TOKEN, "\n".join(captured.output))
        self.assertEqual(self.clients, [])

    async def test_seed_types_are_accepted_and_walls_have_correct_owner(self):
        for kind, seed_id, owner in (("group", "vk", -1), ("group", "1", -1),
                                      ("user", "1", 1), ("post", "-1_1", None)):
            with self.subTest(kind=kind, seed_id=seed_id):
                self.calls.clear()
                payload = deepcopy(BASE)
                payload["seeds"] = [{"type": kind, "id": seed_id}]
                response = await self.post("/collection/start", payload)
                self.assertEqual(response.status_code, 202)
                job = self.store.get(response.json()["collection_id"])
                self.assertEqual((job.status, job.stop_reason), ("completed", "no_text_records"))
                walls = [params["owner_id"] for method, params in self.calls if method == "wall.get"]
                self.assertEqual(walls, [] if owner is None else [str(owner)])

    async def test_parameter_boundaries_and_default_depth_are_applied(self):
        for field, values in (("threshold", (0, 1)), ("max_depth", (1, 5)),
                              ("sample_size", (1, 1000)), ("top_entities", (1, 20))):
            for value in values:
                with self.subTest(field=field, value=value):
                    payload = deepcopy(BASE)
                    payload["rules"][field] = value
                    response = await self.post("/collection/start", payload)
                    self.assertEqual(response.status_code, 202)
                    actual_request = self.runner.call_args.args[3]
                    self.assertEqual(getattr(actual_request.rules, field), value)
        payload = deepcopy(BASE)
        del payload["rules"]["max_depth"]
        response = await self.post("/collection/start", payload)
        self.assertEqual(response.status_code, 202)
        self.assertEqual(self.runner.call_args.args[3].rules.max_depth, 2)

    async def test_identical_starts_have_different_ids(self):
        first = await self.post("/collection/start")
        second = await self.post("/collection/start")
        self.assertEqual((first.status_code, second.status_code), (202, 202))
        self.assertNotEqual(first.json()["collection_id"], second.json()["collection_id"])

    async def test_missing_seed_is_422_without_starting_collector(self):
        self.mode = "missing-seed"
        payload = deepcopy(BASE)
        payload["seeds"] = [{"type": "group", "id": "missing"}]
        response = await self.post("/collection/start", payload)
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["error"]["code"], "VALIDATION_ERROR")
        self.runner.assert_not_awaited()

    async def test_wikineural_alone_and_both_models_preserve_partial_records(self):
        self.seed_text = "Томск"
        for models in ({WIKI_ID: {}}, {**BASE["rules"]["models"], WIKI_ID: {}}):
            with self.subTest(models=list(models)):
                payload = deepcopy(BASE)
                payload["rules"]["models"] = models
                response = await self.post("/collection/start", payload)
                self.assertEqual(response.status_code, 202)
                cid = response.json()["collection_id"]
                progress = await self.client.get(f"/collection/{cid}/progress")
                self.assertEqual(progress.json()["status"], "failed")
                self.assertEqual(progress.json()["error"]["code"], "ML_NOT_AVAILABLE")
                records = await self.client.get(f"/collection/{cid}/records")
                self.assertEqual(records.json()["total"], 1)
                self.assertEqual(records.json()["items"][0]["text"], "Томск")

    async def test_existing_invalid_input_matrix(self):
        for case_id, method, path, body, status, code in CASES + start_cases():
            if case_id == "STA-17/string":
                continue  # Kept as an explicitly open expected failure below.
            with self.subTest(case_id=case_id):
                response = await self.client.request(method, path, content=body,
                                                     headers={"Content-Type": "application/json"})
                self.assertEqual(response.status_code, status)
                if code is not None:
                    self.assertEqual(response.json()["error"]["code"], code)

    @unittest.expectedFailure
    async def test_open_defect_sta17_string_threshold_should_be_rejected(self):
        payload = deepcopy(BASE)
        payload["token"] = "vk1.a.wrong"
        payload["rules"]["threshold"] = "0.5"
        response = await self.post("/collection/start", payload)
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()["error"]["code"], "VALIDATION_ERROR")


if __name__ == "__main__":
    unittest.main()
