"""Clustering by embedding vectors or by one chat call, and cluster naming."""

from __future__ import annotations

import json
import math

from .types import (
    ASSIGN_SYSTEM,
    GROUPING_SYSTEM,
    MAX_EXAMPLES_FOR_ASSIGN,
    MAX_MEMBERS_FOR_NAMING,
    MIN_CLUSTER_SIZE,
    NAMING_SYSTEM,
    SIMILARITY_THRESHOLD,
    ChatFn,
    FailureGroupingError,
    NamedCluster,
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


def embedding_clusters(
    chat: ChatFn,
    base_url: str,
    api_key: str,
    model: str,
    vectors: list[list[float]],
    summaries: list[str],
) -> list[NamedCluster]:
    """Cluster by vector similarity, then name each cluster in one call.

    A cluster whose name call fails keeps a placeholder name and the error as
    its description, so one bad reply cannot lose the other groups.
    """
    labels = cluster_vectors(vectors) if vectors else []
    clusters: dict[int, list[int]] = {}
    for pos, label in enumerate(labels):
        if label != -1:
            clusters.setdefault(label, []).append(pos)

    named: list[NamedCluster] = []
    for label, members in sorted(
        clusters.items(), key=lambda item: len(item[1]), reverse=True
    ):
        contrast = [
            summaries[pos]
            for pos in range(len(summaries))
            if labels[pos] != label
            and any(
                cosine(vectors[pos], vectors[member]) >= SIMILARITY_THRESHOLD - 0.05
                for member in members[:5]
            )
        ][:3]
        try:
            cluster_name = name_cluster(
                chat,
                base_url,
                api_key,
                model,
                [summaries[pos] for pos in members],
                contrast,
            )
        except (
            FailureGroupingError,
            json.JSONDecodeError,
            KeyError,
            TypeError,
            ValueError,
        ) as exc:
            cluster_name = {
                "name": f"Unnamed group ({len(members)} runs)",
                "description": str(exc),
            }
        named.append((cluster_name, members))
    return named


def group_with_chat(
    chat: ChatFn,
    base_url: str,
    api_key: str,
    model: str,
    summaries: list[str],
) -> list[NamedCluster]:
    """Cluster and name the runs in one chat call, with no embedding model.

    ``summaries`` is one entry per run, so duplicates appear more than once.
    A reply that is not JSON fails the whole refresh; a malformed group inside
    a valid reply is dropped.
    """
    numbered = [
        {"n": pos + 1, "summary": summary} for pos, summary in enumerate(summaries)
    ]
    raw = chat(base_url, api_key, model, GROUPING_SYSTEM, json.dumps(numbered))
    try:
        reply = json_object(raw)
    except json.JSONDecodeError as exc:
        raise FailureGroupingError(
            f"grouping reply from {model} is not JSON"
        ) from exc

    taken: set[int] = set()
    clusters: list[NamedCluster] = []
    for item in as_list(reply.get("groups")) or []:
        group = as_dict(item)
        raw_runs = as_list(group.get("runs")) if group is not None else None
        members: list[int] = []
        for value in raw_runs or []:
            # A number the model repeats, or one outside the list, is dropped.
            index = summary_number(value, len(summaries))
            if index is not None and index not in taken and index not in members:
                members.append(index)
        if group is None or len(members) < MIN_CLUSTER_SIZE:
            continue
        taken.update(members)
        clusters.append((_group_name(group, len(members)), members))
    return sorted(clusters, key=lambda cluster: len(cluster[1]), reverse=True)


def assign_with_chat(
    chat: ChatFn,
    base_url: str,
    api_key: str,
    model: str,
    summary: str,
    groups: list[dict[str, object]],
) -> int | None:
    """Index of the group a new run belongs to, or None for no match (one call).

    A reply that cannot be read counts as no match, so the run lands in
    outliers instead of failing the ingest.
    """
    payload = {
        "run": summary,
        "groups": [
            {
                "n": index + 1,
                "name": group.get("name"),
                "description": group.get("description"),
                "examples": _example_summaries(group),
            }
            for index, group in enumerate(groups)
        ],
    }
    raw = chat(base_url, api_key, model, ASSIGN_SYSTEM, json.dumps(payload))
    try:
        reply = json_object(raw)
    except (json.JSONDecodeError, FailureGroupingError):
        return None
    return summary_number(reply.get("group"), len(groups))


def json_object(raw: str) -> dict[str, object]:
    """The outermost JSON object in a model reply."""
    parsed = loads_json(raw[raw.find("{") : raw.rfind("}") + 1])
    obj = as_dict(parsed)
    if obj is None:
        raise FailureGroupingError("model reply is not a JSON object")
    return obj


def summary_number(value: object, count: int) -> int | None:
    """A 1-based summary number from a model reply, as a 0-based index."""
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= count:
        return None
    return value - 1


def _group_name(group: dict[str, object], size: int) -> dict[str, str]:
    name = group.get("name")
    description = group.get("description")
    return {
        "name": (
            name.strip()
            if isinstance(name, str) and name.strip()
            else f"Unnamed group ({size} runs)"
        ),
        "description": description.strip() if isinstance(description, str) else "",
    }


def _example_summaries(group: dict[str, object]) -> list[str]:
    runs = as_list(group.get("runs")) or []
    summaries: list[str] = []
    for raw_run in runs[:MAX_EXAMPLES_FOR_ASSIGN]:
        run = as_dict(raw_run)
        summary = run.get("summary") if run is not None else None
        if isinstance(summary, str):
            summaries.append(summary)
    return summaries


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
