"""Семантическая близость постов для отбора и экспорта."""
import math
import os
from collections.abc import Sequence
from threading import Lock

from runtime import configure_packaged_environment
from services.ner import MLInferenceError, MLNotAvailable


SIMILARITY_MODEL_ID = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
MAX_SEQUENCE_LENGTH = 128
BATCH_SIZE = 16


class SimilarityEncoder:
    """Общий CPU-энкодер, загружаемый при первом семантическом сборе."""

    def __init__(self):
        self._lock = Lock()
        self._tokenizer = None
        self._model = None

    def encode(self, texts: Sequence[str]) -> list[list[float]]:
        if not texts:
            return []
        with self._lock:
            try:
                import torch
                from transformers import AutoModel, AutoTokenizer
            except ImportError as exc:
                raise MLNotAvailable("Недоступны зависимости модели семантической близости.") from exc

            try:
                if self._model is None:
                    configure_packaged_environment()
                    tokenizer = AutoTokenizer.from_pretrained(SIMILARITY_MODEL_ID)
                    model = AutoModel.from_pretrained(SIMILARITY_MODEL_ID, use_safetensors=True)
                    self._tokenizer, self._model = tokenizer, model.eval()

                vectors: list[list[float]] = []
                with torch.inference_mode():
                    for start in range(0, len(texts), BATCH_SIZE):
                        batch = self._tokenizer(
                            list(texts[start:start + BATCH_SIZE]), padding=True, truncation=True,
                            max_length=MAX_SEQUENCE_LENGTH, return_tensors="pt",
                        )
                        hidden = self._model(**batch).last_hidden_state
                        mask = batch["attention_mask"].unsqueeze(-1).to(hidden.dtype)
                        means = (hidden * mask).sum(dim=1) / mask.sum(dim=1).clamp_min(1)
                        vectors.extend(torch.nn.functional.normalize(means, dim=1).tolist())
                return vectors
            except Exception:
                if os.environ.get("SNOWBALL_BUILD_CHECK") == "1":
                    raise
                raise MLInferenceError("Не удалось вычислить семантическую близость постов.") from None


def best_match(
    candidate: Sequence[float], references: dict[str, list[float]],
) -> tuple[str, float]:
    """Векторы нормированы энкодером, скалярное произведение равно косинусу."""
    raw, post_id = max(
        (math.fsum(a * b for a, b in zip(candidate, vector, strict=True)), post_id)
        for post_id, vector in references.items()
    )
    return post_id, max(0.0, min(1.0, raw))


similarity_encoder = SimilarityEncoder()
