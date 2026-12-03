"""OpenAI/OpenRouter-compatible HTTP callers for failure grouping."""

from __future__ import annotations

import math
from typing import cast
from urllib.parse import urlsplit

import httpx

from .types import FailureGroupingError, as_dict, as_list

ALLOWED_SCHEMES = frozenset({"http", "https"})


def validate_base_url(raw: str) -> str:
    cleaned = raw.strip().rstrip("/")
    if not cleaned:
        raise FailureGroupingError("base_url must not be empty")
    parts = urlsplit(cleaned)
    if parts.scheme.lower() not in ALLOWED_SCHEMES or not parts.hostname:
        raise FailureGroupingError(
            "base_url must be a valid http or https URL with a hostname"
        )
    return cleaned


def chat_completion(
    base_url: str, api_key: str, model: str, system: str, user: str
) -> str:
    """One OpenRouter-compatible chat completion; reasoning off (a reasoning
    model otherwise eats the token budget and returns null content)."""
    endpoint = f"{base_url.rstrip('/')}/chat/completions"
    last_error: Exception | None = None
    for _ in range(2):
        try:
            response = httpx.post(
                endpoint,
                headers={"Authorization": f"Bearer {api_key}"},
                json={
                    "model": model,
                    "messages": [
                        {"role": "system", "content": system},
                        {"role": "user", "content": user},
                    ],
                    "max_tokens": 8000,
                    "reasoning": {"enabled": False},
                },
                timeout=60,
            )
            _ = response.raise_for_status()
            payload = cast("object", response.json())
            content, finish_reason = _extract_chat_content(payload)
            if content is None:
                raise FailureGroupingError(
                    f"empty completion from {model} (finish_reason={finish_reason})"
                )
            return content.strip()
        except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError) as exc:
            last_error = exc
    raise FailureGroupingError(f"chat call to {model} failed: {last_error}")


def embed_texts(
    base_url: str, api_key: str, model: str, texts: list[str]
) -> list[list[float]]:
    if not texts:
        return []
    endpoint = f"{base_url.rstrip('/')}/embeddings"
    last_error: Exception | None = None
    for _ in range(2):
        try:
            response = httpx.post(
                endpoint,
                headers={"Authorization": f"Bearer {api_key}"},
                json={"model": model, "input": texts},
                timeout=120,
            )
            _ = response.raise_for_status()
            payload = cast("object", response.json())
            vectors = _extract_embeddings(payload)
            if len(vectors) != len(texts):
                raise FailureGroupingError(
                    f"embedding call to {model} returned {len(vectors)} vectors for {len(texts)} inputs"
                )
            return vectors
        except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError) as exc:
            last_error = exc
    raise FailureGroupingError(f"embedding call to {model} failed: {last_error}")


def _extract_chat_content(payload: object) -> tuple[str | None, object]:
    obj = as_dict(payload)
    if obj is None:
        raise ValueError("chat response was not a JSON object")
    choices = as_list(obj.get("choices"))
    if not choices:
        raise IndexError("chat response missing choices")
    first = as_dict(choices[0])
    if first is None:
        raise TypeError("chat choice was not an object")
    message = as_dict(first.get("message"))
    if message is None:
        raise KeyError("message")
    content = message.get("content")
    finish_reason = first.get("finish_reason")
    if content is None:
        return None, finish_reason
    return str(content), finish_reason


def _extract_embeddings(payload: object) -> list[list[float]]:
    obj = as_dict(payload)
    if obj is None:
        raise ValueError("embedding response was not a JSON object")
    data = as_list(obj.get("data"))
    if data is None:
        raise KeyError("data")
    vectors: list[list[float]] = []
    for raw_item in data:
        item = as_dict(raw_item)
        if item is None:
            raise TypeError("embedding item was not an object")
        raw_embedding = as_list(item.get("embedding"))
        if not raw_embedding:
            raise ValueError("embedding vector was empty or invalid")
        vector: list[float] = []
        for value in raw_embedding:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise TypeError("embedding element was not numeric")
            num = float(value)
            if not math.isfinite(num):
                raise ValueError("embedding element was not finite")
            vector.append(num)
        vectors.append(vector)
    return vectors
