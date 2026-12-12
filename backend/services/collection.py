"""Ограниченный цикл снежного кома для демонстрационного приложения."""
import asyncio
import logging
import math
import random
import unicodedata
from dataclasses import dataclass

import httpx

from api.schemas import StartRequest
from core.jobs import (
    CollectionFailure,
    CollectionJobStore,
    CollectionStopRequested,
    SearchOrigin,
    SeedWallOrigin,
    job_store,
)
from core.models import Record
from core.source import SearchQuery
from services.ner import GLINER_ID, MLInferenceError, MLNotAvailable, ner_extractor
from vk.client import VKAPIError, VKClient
from vk.models import VKPost
from vk.source import VKDataSource


logger = logging.getLogger("snowball.collection")
POSTS_PER_WALL = 100
POSTS_PER_QUERY = 20
MAX_RECORDS = 5000
MAX_TEXT_CHARS = 4000
MAX_ENTITY_CHARS = 100


def normalize_entity(text: str) -> tuple[str, str]:
    query = " ".join(unicodedata.normalize("NFKC", text).split())
    return query.casefold(), query


@dataclass(frozen=True)
class SelectedEntity:
    key: str
    query: str
    source_post_ids: tuple[str, ...]


def select_entities(
    outputs: list[tuple[str, list[dict]]], used: set[str], threshold: float, limit: int,
) -> list[SelectedEntity]:
    """Частота = число постов, содержащих сущность, а не число её повторов."""
    sources: dict[str, dict[str, None]] = {}
    spellings: dict[str, str] = {}
    for post_id, entities in outputs:
        if not isinstance(entities, list):
            raise MLInferenceError("ML-модуль вернул неожиданный формат сущностей.")
        for entity in entities:
            if not isinstance(entity, dict):
                raise MLInferenceError("ML-модуль вернул некорректную сущность.")
            text, score = entity.get("text"), entity.get("score")
            if not isinstance(text, str) or not isinstance(score, (int, float)):
                raise MLInferenceError("ML-модуль вернул некорректные поля сущности.")
            if not math.isfinite(score) or not 0 <= score <= 1:
                raise MLInferenceError("ML-модуль вернул некорректный score сущности.")
            key, query = normalize_entity(text)
            if score < threshold or not key or len(query) > MAX_ENTITY_CHARS or key in used:
                continue
            spellings.setdefault(key, query)
            sources.setdefault(key, {})[post_id] = None
    ranked = sorted(sources, key=lambda key: (-len(sources[key]), key))[:limit]
    return [SelectedEntity(key, spellings[key], tuple(sources[key])) for key in ranked]


async def run_collection(
    collection_id: str,
    seeds: list[Record],
    initial_vk_requests: int,
    request: StartRequest,
    *,
    store: CollectionJobStore | None = None,
    client_factory=None,
    extractor=None,
) -> None:
    """Состояние и результаты живут в одном процессе до его перезапуска."""
    store = store if store is not None else job_store
    extractor = extractor if extractor is not None else ner_extractor
    client = None
    level = selected = 0
    store.start(collection_id)

    async def checkpoint():
        await store.checkpoint(collection_id)

    def update():
        current = store.get(collection_id)
        store.update_counts(
            collection_id,
            records_count=current.records_count,
            expansion_level=level,
            selected_entities_count=selected,
            vk_requests_count=initial_vk_requests + (client.requests_count if client else 0),
        )

    def at_limit():
        return store.get(collection_id).records_count >= MAX_RECORDS

    try:
        await checkpoint()
        update()
        token = request.token.get_secret_value()
        vk_client = (
            VKClient(token, before_request=checkpoint)
            if client_factory is None else client_factory(token)
        )
        async with vk_client as client:
            await checkpoint()
            source = VKDataSource(client)
            store.add_records(
                collection_id, [record for record in seeds if isinstance(record, VKPost)],
                limit=MAX_RECORDS,
            )
            update()
            for seed in seeds:
                if at_limit():
                    break
                if seed.kind in {"group", "user"}:
                    await checkpoint()
                    owner_id = int(seed.id) * (-1 if seed.kind == "group" else 1)
                    try:
                        posts = await source.get_wall_posts(owner_id, limit=POSTS_PER_WALL)
                        store.add_records(
                            collection_id, posts, limit=MAX_RECORDS,
                            origin=SeedWallOrigin(kind="seed_wall", seed_type=seed.kind, seed_id=seed.id),
                        )
                    finally:
                        update()

            await checkpoint()
            if at_limit():
                store.finish(collection_id, stop_reason="record_limit")
                return
            if store.get(collection_id).records_count == 0:
                store.finish(collection_id, stop_reason="no_text_records")
                return

            extractor.validate_models(request.rules.models)
            labels = request.rules.models[GLINER_ID]["labels"]
            cache: dict[str, list[dict]] = {}
            used_queries: set[str] = set()
            rng = random.Random(0)

            for _ in range(request.rules.max_depth):
                all_posts = store.get_records(collection_id, offset=0, limit=MAX_RECORDS)[1]
                sample = (
                    rng.sample(all_posts, request.rules.sample_size)
                    if len(all_posts) > request.rules.sample_size else all_posts
                )
                outputs = []
                for post in sample:
                    if post.key not in cache:
                        await checkpoint()
                        cache[post.key] = await asyncio.to_thread(
                            extractor.extract, post.text[:MAX_TEXT_CHARS],
                            labels, request.rules.threshold,
                        )
                    outputs.append((post.id, cache[post.key]))
                await checkpoint()
                queries = select_entities(
                    outputs, used_queries, request.rules.threshold, request.rules.top_entities,
                )
                selected = len(queries)
                update()
                if not queries:
                    store.finish(collection_id, stop_reason="no_new_entities")
                    return

                before = store.get(collection_id).records_count
                for entity in queries:
                    await checkpoint()
                    used_queries.add(entity.key)
                    try:
                        posts = await source.search(SearchQuery(
                            source="vk", kind="post", text=entity.query, limit=POSTS_PER_QUERY,
                        ))
                        store.add_records(
                            collection_id, posts, limit=MAX_RECORDS, depth=level + 1,
                            origin=SearchOrigin(
                                kind="search", entity=entity.query, source_post_ids=entity.source_post_ids,
                            ),
                        )
                    finally:
                        update()
                    if at_limit():
                        break
                level += 1  # Уровень = число выполненных раундов расширения.
                update()
                await checkpoint()
                if at_limit():
                    store.finish(collection_id, stop_reason="record_limit")
                    return
                if store.get(collection_id).records_count == before:
                    store.finish(collection_id, stop_reason="no_new_records")
                    return
            store.finish(collection_id, stop_reason="max_depth")

    except CollectionStopRequested:
        store.finish(collection_id)
    except MLNotAvailable as exc:
        update()
        store.finish(collection_id, CollectionFailure(code="ML_NOT_AVAILABLE", message=str(exc)))
    except MLInferenceError as exc:
        update()
        store.finish(collection_id, CollectionFailure(code="ML_ERROR", message=str(exc)))
    except (VKAPIError, httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
        update()
        code = f" Код VK: {exc.code}." if isinstance(exc, VKAPIError) else ""
        store.finish(collection_id, CollectionFailure(
            code="VK_ERROR", message="Не удалось получить данные из VK API." + code,
        ))
        logger.warning("Задание %s: ошибка VK | %s", collection_id, type(exc).__name__)
    except Exception as exc:
        # Не позволяем вторичной ошибке обновления скрыть исходный сбой задания.
        try:
            update()
        except Exception:
            pass
        store.finish(collection_id, CollectionFailure(
            code="INTERNAL_ERROR", message="Внутренняя ошибка фонового задания",
        ))
        logger.error("Ошибка задания %s | %s", collection_id, type(exc).__name__)
