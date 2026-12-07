"""Evidence gathering for failed runs: deferred-transcript runs, check reports, and spans."""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import or_
from sqlmodel import Session, col, select

from apo.models.columns import TASK_RUN_LIGHT
from apo.models.db import (
    AgentTaskBatchRunDB,
    AgentTaskCheckReportDB,
    AgentTaskRunDB,
    FailureGroupingSettingsDB,
    OtlpSpanDB,
)

from apo.services.judge_span_links import JUDGE_STEP_PREFIXES
from apo.services.otel_normalization._shared import extract_harness, extract_output

from .visibility import window_cutoff
from .types import (
    MAX_REPLY_CHARS,
    MAX_TOOLS_IN_INPUT,
    FailedCheckItem,
    RefreshScope,
    RunEvidence,
    RunSnapshot,
    SpanBehavior,
    as_dict,
    as_list,
    as_utc,
    trim_text,
)

_QUERY_CHUNK_SIZE = 200
_LEGACY_TOOL_SPAN_NAMES = frozenset(
    {"run_python", "read_file", "list_files", "search_content"}
)
# The run's checks and judges report in the agent's trace, and their verdict text is not something the agent said.
_GRADING_SPAN_PREFIXES = ("check:", "checks.run", *JUDGE_STEP_PREFIXES)
_MODEL_REPLY_OPERATIONS = frozenset(
    {"chat", "text_completion", "generate_content", "invoke_agent"}
)


def gather_evidence(
    session: Session,
    project: str,
    settings: FailureGroupingSettingsDB,
    scope: RefreshScope,
) -> tuple[list[RunEvidence], bool]:
    stmt = (
        select(AgentTaskRunDB)
        .options(*TASK_RUN_LIGHT)
        .join(
            AgentTaskBatchRunDB,
            col(AgentTaskRunDB.batch_run_id) == col(AgentTaskBatchRunDB.id),
        )
        .where(
            col(AgentTaskBatchRunDB.project) == project,
            col(AgentTaskRunDB.status).in_(["failed", "error"]),
        )
    )
    if scope.batch_id is not None:
        stmt = stmt.where(col(AgentTaskRunDB.batch_run_id) == scope.batch_id)
    if scope.run_ids:
        stmt = stmt.where(col(AgentTaskRunDB.id).in_(list(scope.run_ids)))

    cutoff: datetime | None = None
    if scope.since is not None:
        cutoff = as_utc(scope.since)
    elif not scope.is_explicit_backfill and settings.enabled_at is not None:
        cutoff = as_utc(settings.enabled_at)
    # The window bounds every scope, backfills included: older runs are not shown.
    window = window_cutoff(settings)
    if window is not None and (cutoff is None or window > cutoff):
        cutoff = window

    if cutoff is not None:
        stmt = stmt.where(
            or_(
                col(AgentTaskRunDB.completed_at) >= cutoff,
                col(AgentTaskRunDB.started_at) >= cutoff,
            )
        )

    effective_limit = scope.effective_limit()
    rows = session.exec(
        stmt.order_by(
            col(AgentTaskRunDB.started_at).desc(), col(AgentTaskRunDB.id).desc()
        ).limit(effective_limit + 1)
    ).all()
    truncated = len(rows) > effective_limit
    snapshots = [_snapshot_from_run(run) for run in rows[:effective_limit]]
    return _hydrate_evidence(session, project, snapshots), truncated


def evidence_for_run_id(
    session: Session, project: str, run_id: str
) -> RunEvidence | None:
    run = session.exec(
        select(AgentTaskRunDB)
        .options(*TASK_RUN_LIGHT)
        .join(
            AgentTaskBatchRunDB,
            col(AgentTaskRunDB.batch_run_id) == col(AgentTaskBatchRunDB.id),
        )
        .where(
            col(AgentTaskRunDB.id) == run_id,
            col(AgentTaskBatchRunDB.project) == project,
            col(AgentTaskRunDB.status).in_(["failed", "error"]),
        )
    ).first()
    if run is None:
        return None
    return _hydrate_evidence(session, project, [_snapshot_from_run(run)])[0]


def run_payload(
    item: RunEvidence, summary: str, input_hash: str = ""
) -> dict[str, object]:
    run = item.run
    payload: dict[str, object] = {
        "run_id": run.id,
        "task_id": run.task_id,
        "summary": summary,
        "status": run.status,
        "started_at": run.started_at.isoformat() if run.started_at else None,
        "completed_at": run.completed_at.isoformat() if run.completed_at else None,
        "failed_check_count": run.failed_checks,
        "total_check_count": run.total_checks,
        "configured_model": run.configured_model,
    }
    if input_hash:
        payload["input_key"] = input_hash
    return payload


def _snapshot_from_run(run: AgentTaskRunDB) -> RunSnapshot:
    return RunSnapshot(
        id=run.id,
        task_id=run.task_id,
        status=run.status,
        started_at=run.started_at,
        completed_at=run.completed_at,
        failed_checks=run.failed_checks,
        total_checks=run.total_checks,
        configured_model=run.configured_model,
        trace_run_id=run.trace_run_id,
        error_message=run.error_message,
    )


def _hydrate_evidence(
    session: Session, project: str, snapshots: list[RunSnapshot]
) -> list[RunEvidence]:
    if not snapshots:
        return []
    run_ids = [snap.id for snap in snapshots]
    trace_ids = list(
        dict.fromkeys(snap.trace_run_id for snap in snapshots if snap.trace_run_id)
    )
    checks_by_run = _failed_checks_by_run(session, run_ids)
    behavior_by_trace = _span_behaviors_by_trace(session, project, trace_ids)
    empty_behavior: SpanBehavior = {"tool_sequence": [], "last_reply": ""}
    return [
        RunEvidence(
            run=snap,
            checks=checks_by_run.get(snap.id, []),
            behavior=(
                behavior_by_trace.get(snap.trace_run_id, empty_behavior)
                if snap.trace_run_id
                else empty_behavior
            ),
        )
        for snap in snapshots
    ]


def _failed_checks_by_run(
    session: Session, run_ids: list[str]
) -> dict[str, list[FailedCheckItem]]:
    result: dict[str, list[FailedCheckItem]] = {}
    for start in range(0, len(run_ids), _QUERY_CHUNK_SIZE):
        chunk = run_ids[start : start + _QUERY_CHUNK_SIZE]
        rows = session.exec(
            select(
                col(AgentTaskCheckReportDB.run_id),
                col(AgentTaskCheckReportDB.value_json),
            ).where(col(AgentTaskCheckReportDB.run_id).in_(chunk))
        ).all()
        for run_id, report in rows:
            if run_id in result:
                continue
            result[run_id] = _parse_failed_checks(report)
    return result


def _parse_failed_checks(report: object) -> list[FailedCheckItem]:
    raw_items = as_list(report)
    if raw_items is None:
        return []
    items: list[FailedCheckItem] = []
    for raw_entry in raw_items:
        entry = as_dict(raw_entry)
        if entry is not None and not entry.get("pass"):
            items.append(
                {
                    "name": trim_text(entry.get("name")),
                    "reasoning": trim_text(entry.get("reasoning")),
                }
            )
    return items


def _span_behaviors_by_trace(
    session: Session, project: str, trace_ids: list[str]
) -> dict[str, SpanBehavior]:
    grouped_rows: dict[str, list[tuple[str, object]]] = {}
    for start in range(0, len(trace_ids), _QUERY_CHUNK_SIZE):
        chunk = trace_ids[start : start + _QUERY_CHUNK_SIZE]
        rows = session.exec(
            select(
                col(OtlpSpanDB.trace_id),
                col(OtlpSpanDB.span_name),
                col(OtlpSpanDB.attributes),
            )
            .where(
                col(OtlpSpanDB.project_id) == project,
                col(OtlpSpanDB.trace_id).in_(chunk),
            )
            .order_by(col(OtlpSpanDB.start_time))
        ).all()
        for trace_id, span_name, attributes in rows:
            grouped_rows.setdefault(trace_id, []).append((span_name, attributes))

    return {
        trace_id: _extract_span_behavior(span_rows)
        for trace_id, span_rows in grouped_rows.items()
    }


def _extract_span_behavior(rows: list[tuple[str, object]]) -> SpanBehavior:
    tools: list[str] = []
    last_reply = ""
    for span_name, attributes in rows:
        attrs = as_dict(attributes) or {}
        if span_name.startswith(_GRADING_SPAN_PREFIXES) or extract_harness(attrs):
            continue
        tool_label = _tool_label(span_name, attrs)
        if tool_label:
            tools.append(tool_label)
        reply = _agent_reply(attrs)
        if reply:
            last_reply = trim_text(reply, MAX_REPLY_CHARS)
    return {"tool_sequence": tools[:MAX_TOOLS_IN_INPUT], "last_reply": last_reply}


def _agent_reply(attrs: dict[str, object]) -> object:
    reply = attrs.get("ai.response.text") or attrs.get("gen_ai.response.text")
    if reply or attrs.get("gen_ai.operation.name") not in _MODEL_REPLY_OPERATIONS:
        return reply
    return (extract_output(attrs) or {}).get("text")


def _tool_label(span_name: str, attrs: dict[str, object]) -> str | None:
    tool_name = attrs.get("ai.toolCall.name") or attrs.get("gen_ai.tool.name")
    if tool_name or span_name == "ai.toolCall":
        name = str(tool_name or "unknown")
        raw_args = attrs.get("ai.toolCall.args") or attrs.get(
            "gen_ai.tool.call.arguments"
        )
        args = trim_text(raw_args, 80)
        return f"{name}({args})" if args else name
    if attrs.get("gen_ai.operation.name") in ("execute_tool", "tool"):
        args = trim_text(attrs.get("gen_ai.tool.call.arguments"), 80)
        return f"{span_name}({args})" if args else span_name
    if span_name in _LEGACY_TOOL_SPAN_NAMES:
        return span_name
    return None
