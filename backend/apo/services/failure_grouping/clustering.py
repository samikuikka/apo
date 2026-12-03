"""Vector clustering, centroid calculation, and cluster naming."""

from __future__ import annotations

import json
import math

from .types import (
    MAX_MEMBERS_FOR_NAMING,
    MIN_CLUSTER_SIZE,
    NAMING_SYSTEM,
    SIMILARITY_THRESHOLD,
    ChatFn,
    FailureGroupingError,
    as_dict,
    as_list,
    loads_json,
)


def cosine(a: list[float], b: list[float]) -> float:
    if not a or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b, strict=True))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def cluster_vectors(vectors: list[list[float]]) -> list[int]:
    """Greedy single-linkage at a cosine threshold; -1 marks outliers."""
    parent = list(range(len(vectors)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in range(len(vectors)):
        for j in range(i + 1, len(vectors)):
            if (
                find(i) != find(j)
                and cosine(vectors[i], vectors[j]) >= SIMILARITY_THRESHOLD
            ):
                parent[find(j)] = find(i)

    sizes: dict[int, int] = {}
    for i in range(len(vectors)):
        root = find(i)
        sizes[root] = sizes.get(root, 0) + 1
    return [
        find(i) if sizes[find(i)] >= MIN_CLUSTER_SIZE else -1
        for i in range(len(vectors))
    ]


def group_centroid(
    group: dict[str, object], cache: dict[str, object]
) -> list[float] | None:
    member_vectors: list[list[float]] = []
    raw_runs = as_list(group.get("runs"))
    if raw_runs is None:
        return None
    for raw_run in raw_runs:
        run = as_dict(raw_run)
        if run is None:
            continue
        key = run.get("input_key")
        entry = as_dict(cache.get(key)) if isinstance(key, str) else None
        vec = _parse_float_vector(entry.get("embedding")) if entry is not None else None
        if vec:
            member_vectors.append(vec)
    if not member_vectors:
        return None
    dims = len(member_vectors[0])
    compatible = [v for v in member_vectors if len(v) == dims]
    if not compatible:
        return None
    return [
        sum(vec[d] for vec in compatible) / len(compatible)
        for d in range(dims)
    ]


def name_cluster(
    chat: ChatFn,
    base_url: str,
    api_key: str,
    model: str,
    member_summaries: list[str],
    contrast_summaries: list[str],
) -> dict[str, str]:
    payload = json.dumps(
        {
            "members": member_summaries[:MAX_MEMBERS_FOR_NAMING],
            "contrasts": contrast_summaries[:3],
        }
    )
    raw = chat(base_url, api_key, model, NAMING_SYSTEM, payload)
    start = raw.find("{")
    end = raw.rfind("}")
    if start == -1 or end <= start:
        raise FailureGroupingError("cluster naming response did not contain JSON")
    parsed = as_dict(loads_json(raw[start : end + 1]))
    if parsed is None:
        raise FailureGroupingError("cluster naming response was not a JSON object")
    raw_name = parsed.get("name")
    raw_description = parsed.get("description")
    if not isinstance(raw_name, str) or not raw_name.strip():
        raise FailureGroupingError("cluster naming response missing name")
    if not isinstance(raw_description, str) or not raw_description.strip():
        raise FailureGroupingError("cluster naming response missing description")
    return {"name": raw_name.strip(), "description": raw_description.strip()}


def _parse_float_vector(raw: object) -> list[float] | None:
    items = as_list(raw)
    if not items:
        return None
    out: list[float] = []
    for value in items:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        out.append(float(value))
    return out
