from asyncio import Event
from datetime import datetime, timezone
from itertools import islice
from threading import Lock
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field

from vk.models import VKPost


CollectionStatus = Literal["queued", "running", "paused", "stopping", "stopped", "completed", "failed"]
CollectionCommand = Literal["pause", "resume", "stop"]

CONTROL_TRANSITIONS: dict[CollectionCommand, dict[CollectionStatus, CollectionStatus]] = {
    "pause": {"running": "paused", "paused": "paused"},
    "resume": {"paused": "running", "running": "running"},
    "stop": {
        "queued": "stopping", "running": "stopping", "paused": "stopping",
        "stopping": "stopping", "stopped": "stopped",
    },
}


class CollectionStateConflict(Exception):
    pass


class CollectionStopRequested(Exception):
    pass


class CollectionFailure(BaseModel):
    model_config = ConfigDict(frozen=True)

    code: Literal["ML_NOT_AVAILABLE", "ML_ERROR", "VK_ERROR", "INTERNAL_ERROR"]
    message: str


class CollectionProgress(BaseModel):
    model_config = ConfigDict(frozen=True)

    collection_id: str
    status: CollectionStatus
    started_at: datetime | None = None
    finished_at: datetime | None = None
    records_count: int = Field(default=0, ge=0)
    expansion_level: int = Field(default=0, ge=0)
    selected_entities_count: int = Field(default=0, ge=0)
    vk_requests_count: int = Field(default=0, ge=0)
    error: CollectionFailure | None = None
    stop_reason: Literal[
        "max_depth", "no_text_records", "no_new_entities", "no_new_records", "record_limit",
        "user_stopped",
    ] | None = None


class SeedPostOrigin(BaseModel):
    """Пост передан непосредственно в списке seeds."""

    kind: Literal["seed_post"]


class SeedWallOrigin(BaseModel):
    """Пост загружен со стены начального сообщества или пользователя."""

    kind: Literal["seed_wall"]
    seed_type: Literal["group", "user"]
    seed_id: str = Field(description="ID сообщества или пользователя, полученный от VK.")


class SearchOrigin(BaseModel):
    """Пост впервые найден поиском по сущности."""

    kind: Literal["search"]
    entity: str = Field(min_length=1, description="Текст сущности, отправленный в поисковый запрос.")
    source_post_ids: tuple[str, ...] = Field(
        min_length=1,
        description="ID уникальных постов из обработанной выборки, в которых модель нашла эту сущность.",
    )


RecordOrigin = Annotated[SeedPostOrigin | SeedWallOrigin | SearchOrigin, Field(discriminator="kind")]


class CollectionRecord(VKPost):
    depth: int = Field(ge=0, description="Номер волны первого обнаружения. Начальные посты имеют глубину 0.")
    origin: RecordOrigin


class CollectionRecords(BaseModel):
    collection_id: str
    total: int
    offset: int
    limit: int
    items: list[CollectionRecord]


class CollectionJobStore:
    """Состояния заданий в памяти одного процесса бэкенда."""

    def __init__(self):
        self._jobs: dict[str, CollectionProgress] = {}
        self._lock = Lock()
        self._records: dict[str, dict[str, CollectionRecord]] = {}
        self._pause_waiters: dict[str, Event] = {}

    def create(self, vk_requests_count: int = 0) -> CollectionProgress:
        job = CollectionProgress(
            collection_id=str(uuid4()),
            status="queued",
            vk_requests_count=vk_requests_count,
        )

        with self._lock:
            self._jobs[job.collection_id] = job
            self._records[job.collection_id] = {}

        return job.model_copy(deep=True)

    def get(self, collection_id: str) -> CollectionProgress | None:
        with self._lock:
            job = self._jobs.get(collection_id)
            return job.model_copy(deep=True) if job is not None else None

    def start(self, collection_id: str) -> None:
        with self._lock:
            job = self._jobs[collection_id]
            if job.status == "stopping":
                return
            if job.status != "queued":
                raise ValueError("Задание уже запущено или завершено")

            self._jobs[collection_id] = job.model_copy(
                update={
                    "status": "running",
                    "started_at": datetime.now(timezone.utc),
                }
            )

    def control(self, collection_id: str, command: CollectionCommand) -> CollectionProgress | None:
        """Вызывать из того же event loop, в котором работает сбор."""
        with self._lock:
            job = self._jobs.get(collection_id)
            if job is None:
                return None
            status = CONTROL_TRANSITIONS[command].get(job.status)
            if status is None:
                raise CollectionStateConflict(job.status)

            job = job.model_copy(update={"status": status})
            self._jobs[collection_id] = job
            if status != "paused":
                waiter = self._pause_waiters.pop(collection_id, None)
                if waiter is not None:
                    waiter.set()
            return job

    async def checkpoint(self, collection_id: str) -> None:
        while True:
            with self._lock:
                status = self._jobs[collection_id].status
                if status == "stopping":
                    raise CollectionStopRequested
                if status != "paused":
                    return
                waiter = self._pause_waiters.setdefault(collection_id, Event())
            await waiter.wait()

    def update_counts(
        self,
        collection_id: str,
        *,
        records_count: int,
        expansion_level: int,
        selected_entities_count: int,
        vk_requests_count: int,
    ) -> None:
        values = {
            "records_count": records_count,
            "expansion_level": expansion_level,
            "selected_entities_count": selected_entities_count,
            "vk_requests_count": vk_requests_count,
        }

        if any(type(value) is not int or value < 0 for value in values.values()):
            raise ValueError("Счётчики должны быть неотрицательными целыми числами")

        with self._lock:
            job = self._jobs[collection_id]
            if job.status not in {"running", "paused", "stopping"}:
                raise ValueError("Обновлять можно только активное задание")

            self._jobs[collection_id] = job.model_copy(update=values)

    def add_records(
        self, collection_id: str, posts: list[VKPost], *, limit: int,
        depth: int = 0, origin: RecordOrigin | None = None,
    ) -> None:
        if origin is None:
            origin = SeedPostOrigin(kind="seed_post")

        with self._lock:
            job = self._jobs[collection_id]
            if job.status not in {"running", "paused", "stopping"}:
                raise ValueError("Добавлять записи можно только в активное задание")
            records = self._records[collection_id]
            for post in posts:
                if not isinstance(post, VKPost):
                    raise TypeError("Ожидался пост VK")
                if len(records) >= limit:
                    break
                if post.text.strip() and post.key not in records:
                    records[post.key] = CollectionRecord(
                        **post.model_dump(include=set(VKPost.model_fields)),
                        depth=depth, origin=origin,
                    )
            self._jobs[collection_id] = job.model_copy(update={"records_count": len(records)})

    def get_records(
        self, collection_id: str, *, offset: int, limit: int,
    ) -> tuple[int, list[CollectionRecord]] | None:
        with self._lock:
            if collection_id not in self._jobs:
                return None
            records = self._records[collection_id]
            page = list(islice(records.values(), offset, offset + limit))
            return len(records), [post.model_copy(deep=True) for post in page]

    def finish(
        self,
        collection_id: str,
        error: CollectionFailure | None = None,
        *,
        stop_reason: str | None = None,
    ) -> None:
        with self._lock:
            job = self._jobs[collection_id]
            if job.status not in {"running", "paused", "stopping"}:
                raise ValueError("Завершать можно только активное задание")

            status = "failed" if error is not None else "completed"
            if job.status == "stopping":
                status = "stopped"
                error = None
                stop_reason = "user_stopped"

            self._jobs[collection_id] = job.model_copy(
                update={
                    "status": status,
                    "finished_at": datetime.now(timezone.utc),
                    "error": error,
                    "stop_reason": stop_reason,
                }
            )


job_store = CollectionJobStore()
