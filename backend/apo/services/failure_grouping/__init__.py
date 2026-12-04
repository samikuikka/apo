"""Failure grouping: cluster a project's failed runs into named modes.

Two paths share one summary+embedding cache:
- Automatic online pass (``ingest_failed_run``): when a new failed run finishes
  after ``settings.enabled_at``, summarize and embed that single run, match it
  against existing group centroids (zero naming calls), or place it in outliers.
  Once enough new outliers accumulate, re-cluster the active window since
  ``enabled_at``. Old runs before ``enabled_at`` are never touched automatically.
- Explicit scoped refresh (``refresh_groups``): manual or agent-driven backfill
  with an explicit scope (``since``, ``last``, ``batch_id``, ``run_ids``),
  always bounded by ``limit`` (default 200). With no backfill flags, refreshes
  only runs from ``enabled_at`` onward.

With an empty ``embedding_model`` (a provider with chat only, such as
Anthropic), the summary model also clusters and names the runs in one call,
and matches each new run to a group by name in one call.

Spend rules: nothing runs while settings are disabled or keyless, and cached
behavior-input hashes for the active models are never re-billed.
"""

from __future__ import annotations

import logging
import threading
from datetime import datetime, timezone

from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, col

from apo.models.db import FailureGroupingSettingsDB, FailureGroupingStateDB
from apo.models.schemas import JsonValue

from .client import chat_completion as _chat
from .client import embed_texts as _embed
from .client import validate_base_url
from .clustering import (
    assign_with_chat,
    cosine,
    embedding_clusters,
    group_centroid,
    group_with_chat,
)
from .evidence import evidence_for_run_id, gather_evidence, run_payload
from .visibility import prune_old_runs, window_cutoff
from .types import (
    ASSIGN_SYSTEM,
    AUTO_RECLUSTER_UNMATCHED_THRESHOLD,
    DEFAULT_BASE_URL,
    DEFAULT_EMBEDDING_MODEL,
    DEFAULT_REFRESH_LIMIT,
    DEFAULT_SUMMARY_MODEL,
    GROUPING_SYSTEM,
    MAX_REFRESH_LIMIT,
    MIN_CLUSTER_SIZE,
    SIMILARITY_THRESHOLD,
    SUMMARY_SYSTEM,
    ChatFn,
    EmbedFn,
    FailureGroupingError,
    NamedCluster,
    PreviewResult,
    RefreshAlreadyRunningError,
    RefreshScope,
    as_dict,
    as_list,
    as_utc,
    input_key,
)

logger = logging.getLogger(__name__)

_LOCKS_GUARD = threading.Lock()
_PROJECT_LOCKS: dict[str, threading.Lock] = {}

__all__ = [
    "ASSIGN_SYSTEM",
    "AUTO_RECLUSTER_UNMATCHED_THRESHOLD",
    "DEFAULT_BASE_URL",
    "DEFAULT_EMBEDDING_MODEL",
    "DEFAULT_REFRESH_LIMIT",
    "DEFAULT_SUMMARY_MODEL",
    "FailureGroupingError",
    "GROUPING_SYSTEM",
    "MAX_REFRESH_LIMIT",
    "MIN_CLUSTER_SIZE",
    "PreviewResult",
    "RefreshAlreadyRunningError",
    "RefreshScope",
    "SIMILARITY_THRESHOLD",
    "_chat",
    "_embed",
    "claim_refresh_slot",
    "get_settings",
    "get_state",
    "ingest_failed_run",
    "preview_refresh",
    "project_lock",
    "recover_interrupted_refreshes",
    "refresh_groups",
    "update_settings",
]


def project_lock(project: str) -> threading.Lock:
    """Serialize background auto-ingest and refresh per project."""
    with _LOCKS_GUARD:
        lock = _PROJECT_LOCKS.get(project)
        if lock is None:
            lock = threading.Lock()
            _PROJECT_LOCKS[project] = lock
        return lock


def get_settings(session: Session, project: str) -> FailureGroupingSettingsDB:
    settings = session.get(FailureGroupingSettingsDB, project)
    if settings is None:
        settings = FailureGroupingSettingsDB(project=project)
    return settings


def update_settings(
    session: Session,
    project: str,
    *,
    enabled: bool | None = None,
    base_url: str | None = None,
    api_key: str | None = None,
    summary_model: str | None = None,
    embedding_model: str | None = None,
    window_days: int | None = None,
    updated_by_user_id: str | None = None,
) -> FailureGroupingSettingsDB:
    settings = session.get(FailureGroupingSettingsDB, project)
    if settings is None:
        settings = FailureGroupingSettingsDB(project=project)
        session.add(settings)
    was_enabled = settings.enabled
    if base_url is not None:
        settings.base_url = validate_base_url(base_url)
    if api_key is not None:
        cleaned_key = api_key.strip()
        settings.api_key = cleaned_key or None
    if summary_model is not None:
        cleaned_summary = summary_model.strip()
        if not cleaned_summary:
            raise FailureGroupingError("summary_model must not be empty")
        settings.summary_model = cleaned_summary
    if embedding_model is not None:
        # Empty is a real choice: the summary model then groups the runs itself.
        settings.embedding_model = embedding_model.strip()
    if window_days is not None:
        # 0 keeps every run.
        settings.window_days = window_days or None
    if enabled is not None:
        settings.enabled = enabled
    if settings.enabled and not settings.api_key:
        raise FailureGroupingError("enabling failure grouping requires an API key")
    now = datetime.now(timezone.utc)
    if settings.enabled and (not was_enabled or settings.enabled_at is None):
        settings.enabled_at = now
    settings.updated_by_user_id = updated_by_user_id
    settings.updated_at = now
    session.add(settings)
    session.commit()
    session.refresh(settings)
    return settings


def get_state(session: Session, project: str) -> FailureGroupingStateDB:
    state = session.get(FailureGroupingStateDB, project)
    if state is None:
        state = FailureGroupingStateDB(project=project)
    return state


def claim_refresh_slot(session: Session, project: str) -> FailureGroupingStateDB:
    """Atomically mark the project's state row as ``running`` or raise 409."""
    existing = session.get(FailureGroupingStateDB, project)
    if existing is None:
        created = FailureGroupingStateDB(project=project, status="running", error=None)
        session.add(created)
        try:
            session.commit()
        except IntegrityError as exc:
            session.rollback()
            raise RefreshAlreadyRunningError("a refresh is already running") from exc
        session.refresh(created)
        return created

    result = session.exec(
        update(FailureGroupingStateDB)
        .where(
            col(FailureGroupingStateDB.project) == project,
            col(FailureGroupingStateDB.status) != "running",
        )
        .values(status="running", error=None)
    )
    if result.rowcount == 0:
        session.rollback()
        raise RefreshAlreadyRunningError("a refresh is already running")
    session.commit()
    session.expire(existing)
    return get_state(session, project)


def recover_interrupted_refreshes(session: Session) -> int:
    """Mark refreshes stranded as ``running`` by a process restart as errored.

    A refresh runs only in the background of the process that claimed it, so
    at boot none can legitimately be running; without this sweep a restart
    mid-refresh would leave the 409 guard on forever.
    """
    result = session.exec(
        update(FailureGroupingStateDB)
        .where(col(FailureGroupingStateDB.status) == "running")
        .values(status="error", error="refresh interrupted by a backend restart")
    )
    session.commit()
    return result.rowcount


def preview_refresh(
    session: Session,
    project: str,
    scope: RefreshScope | None = None,
) -> PreviewResult:
    """Dry-run scope count before spending tokens. Zero model calls, no writes."""
    effective_scope = scope or RefreshScope()
    settings = get_settings(session, project)
    state = get_state(session, project)
    cache = _copy_cache(state.summaries_json)
    fallback_summary, fallback_embedding = _legacy_cache_models(
        state.groups_json, settings
    )

    evidence, truncated = gather_evidence(session, project, settings, effective_scope)
    cached_runs = 0
    uncached_runs = 0
    for item in evidence:
        key = input_key(item.behavior_input())
        entry = cache.get(key)
        if _is_ready(entry, settings, fallback_summary, fallback_embedding):
            cached_runs += 1
        else:
            uncached_runs += 1

    return {
        "project": project,
        "matched_runs": len(evidence),
        "cached_runs": cached_runs,
        "uncached_runs": uncached_runs,
        "limit": effective_scope.effective_limit(),
        "truncated": truncated,
        "scope": effective_scope.describe(settings.enabled_at, settings.window_days),
    }


def refresh_groups(
    session: Session,
    project: str,
    *,
    scope: RefreshScope | None = None,
    chat: ChatFn | None = None,
    embed: EmbedFn | None = None,
) -> FailureGroupingStateDB:
    """Run the full pipeline over ``scope`` and store the result.

    Callers may inject the model functions (tests do); the module-level
    ``_chat``/``_embed`` are resolved at call time so they stay patchable.
    """
    chat_fn = chat or _chat
    embed_fn = embed or _embed
    effective_scope = scope or RefreshScope()
    settings = get_settings(session, project)
    if not settings.enabled or not settings.api_key:
        raise FailureGroupingError("failure grouping is disabled or has no API key")

    uses_embeddings = _uses_embeddings(settings)
    state = get_state(session, project)
    cache = _copy_cache(state.summaries_json)
    fallback_summary, fallback_embedding = _legacy_cache_models(
        state.groups_json, settings
    )

    evidence, _ = gather_evidence(session, project, settings, effective_scope)
    behavior_inputs = [item.behavior_input() for item in evidence]
    keys = [input_key(behavior_input) for behavior_input in behavior_inputs]

    for key, behavior_input in zip(keys, behavior_inputs, strict=True):
        if not _has_valid_summary(
            cache.get(key), settings.summary_model, fallback_summary
        ):
            cache[key] = {
                "summary": chat_fn(
                    settings.base_url,
                    settings.api_key,
                    settings.summary_model,
                    SUMMARY_SYSTEM,
                    behavior_input,
                ),
                "summary_model": settings.summary_model,
            }

    if uses_embeddings:
        unique_scope_keys = list(dict.fromkeys(keys))
        pending = [
            key
            for key in unique_scope_keys
            if not _has_valid_embedding(
                cache.get(key),
                settings.summary_model,
                settings.embedding_model,
                fallback_summary,
                fallback_embedding,
            )
        ]
        for start in range(0, len(pending), 32):
            batch = pending[start : start + 32]
            vectors = embed_fn(
                settings.base_url,
                settings.api_key,
                settings.embedding_model,
                [_entry_summary(cache[key]) for key in batch],
            )
            if len(vectors) != len(batch):
                raise FailureGroupingError(
                    f"embedding model returned {len(vectors)} vectors for {len(batch)} summaries"
                )
            for key, vector in zip(batch, vectors, strict=True):
                entry = dict(cache[key])
                entry["embedding"] = vector
                entry["embedding_model"] = settings.embedding_model
                cache[key] = entry

    summarized: list[tuple[int, list[float], str]] = []
    for index in range(len(evidence)):
        if not _is_ready(
            cache.get(keys[index]), settings, fallback_summary, fallback_embedding
        ):
            continue
        # Without embeddings the vector stays empty: grouping reads the summaries.
        summarized.append(
            (
                index,
                _entry_embedding(cache.get(keys[index])),
                _entry_summary(cache[keys[index]]),
            )
        )

    summaries = [summary for _, _, summary in summarized]
    named_clusters: list[NamedCluster] = []
    if uses_embeddings and summarized:
        named_clusters = embedding_clusters(
            chat_fn,
            settings.base_url,
            settings.api_key,
            settings.summary_model,
            [vector for _, vector, _ in summarized],
            summaries,
        )
    elif len(summarized) >= MIN_CLUSTER_SIZE:
        named_clusters = group_with_chat(
            chat_fn,
            settings.base_url,
            settings.api_key,
            settings.summary_model,
            summaries,
        )

    groups: list[dict[str, object]] = []
    for named, members in named_clusters:
        groups.append(
            {
                "name": named["name"],
                "description": named["description"],
                "size": len(members),
                "runs": [
                    run_payload(
                        evidence[summarized[pos][0]],
                        summarized[pos][2],
                        keys[summarized[pos][0]],
                    )
                    for pos in members
                ],
            }
        )

    grouped = {pos for _, members in named_clusters for pos in members}
    outlier_positions = [pos for pos in range(len(summarized)) if pos not in grouped]
    outliers = [evidence[summarized[pos][0]].run.id for pos in outlier_positions]
    outlier_runs = [
        run_payload(
            evidence[summarized[pos][0]],
            summarized[pos][2],
            keys[summarized[pos][0]],
        )
        for pos in outlier_positions
    ]
    result: dict[str, JsonValue] = {
        "model": settings.summary_model,
        "embedding_model": settings.embedding_model,
        "groups": list[object](groups),
        "outliers": list[object](outliers),
        "outlier_runs": list[object](outlier_runs),
        "unmatched_since_recluster": 0,
    }
    if uses_embeddings:
        # Only the vector path has a similarity threshold; chat-only has none.
        result["threshold"] = SIMILARITY_THRESHOLD
    state = _persist_state(session, state, result, cache)
    logger.info(
        "Failure grouping refreshed for %s (%s): %d groups, %d outliers",
        project,
        effective_scope.describe(settings.enabled_at, settings.window_days),
        len(groups),
        len(outliers),
    )
    return state


def ingest_failed_run(
    session: Session,
    project: str,
    run_id: str,
    *,
    chat: ChatFn | None = None,
    embed: EmbedFn | None = None,
    recluster_threshold: int = AUTO_RECLUSTER_UNMATCHED_THRESHOLD,
) -> FailureGroupingStateDB | None:
    """Automatic online pass for one newly completed failed run.

    Skips silently (zero tokens) if grouping is disabled, keyless, running a
    full refresh, already recorded, or if the run finished before
    ``settings.enabled_at``. Matches against existing group centroids first (no
    naming call); if unmatched, appends to outliers and re-clusters the active
    window once enough new unmatched runs accumulate. With no embedding model
    the match goes through one chat call per new run instead.
    """
    settings = get_settings(session, project)
    if not settings.enabled or not settings.api_key:
        return None

    evidence = evidence_for_run_id(session, project, run_id)
    if evidence is None:
        return None

    run_ts = evidence.run.completed_at or evidence.run.started_at
    for floor in (settings.enabled_at, window_cutoff(settings)):
        if floor is not None and run_ts is not None and as_utc(run_ts) < as_utc(floor):
            return None

    state = get_state(session, project)
    if state.status == "running":
        return None

    existing = dict(state.groups_json or {})
    groups = _copy_dict_list(existing.get("groups"))
    outliers = _copy_str_list(existing.get("outliers"))
    outlier_runs = _copy_dict_list(existing.get("outlier_runs"))
    if _run_already_recorded(evidence.run.id, groups, outliers):
        return state

    chat_fn = chat or _chat
    embed_fn = embed or _embed
    cache = _copy_cache(state.summaries_json)
    fallback_summary, fallback_embedding = _legacy_cache_models(
        state.groups_json, settings
    )

    behavior_input = evidence.behavior_input()
    key = input_key(behavior_input)
    uses_embeddings = _uses_embeddings(settings)

    if not _has_valid_summary(cache.get(key), settings.summary_model, fallback_summary):
        cache[key] = {
            "summary": chat_fn(
                settings.base_url,
                settings.api_key,
                settings.summary_model,
                SUMMARY_SYSTEM,
                behavior_input,
            ),
            "summary_model": settings.summary_model,
        }

    if uses_embeddings and not _has_valid_embedding(
        cache.get(key),
        settings.summary_model,
        settings.embedding_model,
        fallback_summary,
        fallback_embedding,
    ):
        vectors = embed_fn(
            settings.base_url,
            settings.api_key,
            settings.embedding_model,
            [_entry_summary(cache[key])],
        )
        if not vectors:
            raise FailureGroupingError("embedding model returned no vectors")
        entry = dict(cache[key])
        entry["embedding"] = vectors[0]
        entry["embedding_model"] = settings.embedding_model
        cache[key] = entry

    summary = _entry_summary(cache[key])
    new_vector = _entry_embedding(cache.get(key))
    if uses_embeddings and not new_vector:
        raise FailureGroupingError("cached embedding was invalid")

    cache_as_objects: dict[str, object] = dict(cache)
    best_index: int | None = None
    if uses_embeddings:
        best_similarity = SIMILARITY_THRESHOLD
        for idx, group in enumerate(groups):
            centroid = group_centroid(group, cache_as_objects)
            if centroid is None or len(centroid) != len(new_vector):
                continue
            sim = cosine(new_vector, centroid)
            if sim >= best_similarity:
                best_similarity = sim
                best_index = idx
    elif groups:
        best_index = assign_with_chat(
            chat_fn,
            settings.base_url,
            settings.api_key,
            settings.summary_model,
            summary,
            groups,
        )
    unmatched_since_recluster = _read_int(existing.get("unmatched_since_recluster"), 0)
    payload = run_payload(evidence, summary, key)

    if best_index is not None:
        group = groups[best_index]
        existing_runs = _copy_dict_list(group.get("runs"))
        existing_runs.insert(0, payload)
        group["runs"] = existing_runs
        group["size"] = len(existing_runs)
    else:
        outliers.insert(0, evidence.run.id)
        outlier_runs.insert(0, payload)
        unmatched_since_recluster += 1

    threshold = _read_float(
        existing.get("threshold"), SIMILARITY_THRESHOLD if uses_embeddings else None
    )
    updated_result: dict[str, JsonValue] = {
        "model": _read_str(existing.get("model"), settings.summary_model),
        "embedding_model": _read_str(
            existing.get("embedding_model"), settings.embedding_model
        ),
        "groups": list[object](groups),
        "outliers": list[object](outliers),
        "outlier_runs": list[object](outlier_runs),
        "unmatched_since_recluster": unmatched_since_recluster,
    }
    if threshold is not None:
        updated_result["threshold"] = threshold
    updated_result = prune_old_runs(updated_result, window_cutoff(settings))
    state = _persist_state(session, state, updated_result, cache)

    if best_index is None and unmatched_since_recluster >= recluster_threshold:
        return refresh_groups(
            session,
            project,
            scope=RefreshScope(),
            chat=chat_fn,
            embed=embed_fn,
        )
    return state


def _persist_state(
    session: Session,
    state: FailureGroupingStateDB,
    result: dict[str, JsonValue],
    cache: dict[str, dict[str, object]],
) -> FailureGroupingStateDB:
    state.status = "ready"
    state.error = None
    state.refreshed_at = datetime.now(timezone.utc)
    state.groups_json = result
    state.summaries_json = {k: v for k, v in cache.items()}
    session.add(state)
    session.commit()
    session.refresh(state)
    return state


def _copy_cache(raw: dict[str, JsonValue] | None) -> dict[str, dict[str, object]]:
    out: dict[str, dict[str, object]] = {}
    if not raw:
        return out
    for key, value in raw.items():
        entry = as_dict(value)
        if entry is not None:
            out[key] = dict(entry)
    return out


def _legacy_cache_models(
    groups_json: dict[str, JsonValue] | None, settings: FailureGroupingSettingsDB
) -> tuple[str, str]:
    existing = groups_json or {}
    return (
        _read_str(existing.get("model"), settings.summary_model),
        _read_str(existing.get("embedding_model"), settings.embedding_model),
    )


def _uses_embeddings(settings: FailureGroupingSettingsDB) -> bool:
    """An empty embedding model means the summary model groups runs itself."""
    return bool(settings.embedding_model.strip())


def _is_ready(
    entry: dict[str, object] | None,
    settings: FailureGroupingSettingsDB,
    fallback_summary: str,
    fallback_embedding: str,
) -> bool:
    """Whether a cache entry holds everything the current mode still needs."""
    if _uses_embeddings(settings):
        return _has_valid_embedding(
            entry,
            settings.summary_model,
            settings.embedding_model,
            fallback_summary,
            fallback_embedding,
        )
    return _has_valid_summary(entry, settings.summary_model, fallback_summary)


def _has_valid_summary(
    entry: dict[str, object] | None,
    summary_model: str,
    fallback_summary_model: str,
) -> bool:
    if not entry or not isinstance(entry.get("summary"), str):
        return False
    stored_model = entry.get("summary_model")
    effective_model = (
        stored_model if isinstance(stored_model, str) else fallback_summary_model
    )
    return effective_model == summary_model


def _has_valid_embedding(
    entry: dict[str, object] | None,
    summary_model: str,
    embedding_model: str,
    fallback_summary_model: str,
    fallback_embedding_model: str,
) -> bool:
    if not _has_valid_summary(entry, summary_model, fallback_summary_model):
        return False
    if entry is None or not _entry_embedding(entry):
        return False
    stored_model = entry.get("embedding_model")
    effective_model = (
        stored_model if isinstance(stored_model, str) else fallback_embedding_model
    )
    return effective_model == embedding_model


def _entry_summary(entry: dict[str, object]) -> str:
    return str(entry.get("summary", ""))


def _entry_embedding(entry: dict[str, object] | None) -> list[float]:
    """The cached vector, or empty when the entry has none or it is malformed."""
    raw = as_list(entry.get("embedding")) if entry else None
    if not raw:
        return []
    vector: list[float] = []
    for item in raw:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            return []
        vector.append(float(item))
    return vector


def _copy_dict_list(raw: object) -> list[dict[str, object]]:
    items = as_list(raw)
    if items is None:
        return []
    out: list[dict[str, object]] = []
    for item in items:
        parsed = as_dict(item)
        if parsed is not None:
            out.append(dict(parsed))
    return out


def _copy_str_list(raw: object) -> list[str]:
    items = as_list(raw)
    if items is None:
        return []
    return [str(item) for item in items if item is not None]


def _run_already_recorded(
    run_id: str, groups: list[dict[str, object]], outliers: list[str]
) -> bool:
    if run_id in outliers:
        return True
    for group in groups:
        runs = as_list(group.get("runs"))
        if runs is None:
            continue
        for raw_run in runs:
            run = as_dict(raw_run)
            if run is not None and run.get("run_id") == run_id:
                return True
    return False


def _read_str(value: object, default: str) -> str:
    return value if isinstance(value, str) and value else default


def _read_int(value: object, default: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return default
    return value


def _read_float(value: object, default: float | None) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    return float(value)
