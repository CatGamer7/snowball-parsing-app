import asyncio
import time
from collections.abc import Awaitable, Callable

import httpx

API_URL = "https://api.vk.com/method/"
API_VERSION = "5.199"
MIN_INTERVAL = 0.34  # VK разрешает не больше ~3 запросов в секунду


VK_AUTH_ERROR_CODES = frozenset({5, 27, 28})
VK_RATE_LIMIT_CODES = frozenset({6, 9, 29})


class VKAPIError(Exception):

    def __init__(self, code: int, message: str):
        super().__init__(f"VK API error {code}: {message}")
        self.code = code
        self.message = message


class VKClient:
    """Вызов методов VK API с соблюдением лимита частоты запросов."""

    def __init__(
        self, token: str, timeout: float = 10.0, *,
        before_request: Callable[[], Awaitable[None]] | None = None,
    ):
        self._http = httpx.AsyncClient(
            base_url=API_URL,
            headers={"Authorization": f"Bearer {token}"},
            timeout=timeout,
        )
        self._lock = asyncio.Lock()
        self._last_call = 0.0
        self._before_request = before_request
        self.requests_count = 0

    def set_token(self, token: str) -> None:
        self._http.headers["Authorization"] = f"Bearer {token}"

    async def call(self, method: str, **params) -> dict | list:
        params = {k: v for k, v in params.items() if v is not None}
        params["v"] = API_VERSION

        # Выдерживаем паузу между запросами
        async with self._lock:
            wait = MIN_INTERVAL - (time.monotonic() - self._last_call)
            if wait > 0:
                await asyncio.sleep(wait)
            if self._before_request is not None:
                await self._before_request()
            self._last_call = time.monotonic()

        self.requests_count += 1
        response = await self._http.post(method, data=params)
        response.raise_for_status()
        payload = response.json()

        if "error" in payload:
            error = payload["error"]
            raise VKAPIError(error.get("error_code", -1), error.get("error_msg", ""))
        return payload["response"]

    async def close(self) -> None:
        await self._http.aclose()

    async def __aenter__(self) -> "VKClient":
        return self

    async def __aexit__(self, *exc) -> None:
        await self.close()
