# pyright: reportCallInDefaultInitializer=false, reportUnusedCallResult=false

"""
Legacy batch ingestion API (deprecated; use the OTLP path).

This route accepts apo's custom event protocol (``run-create``, ``call-create``,
``call-update``, ``score-create``) at ``POST /api/v1/ingestion``. It is
superseded by the canonical OTLP receiver at ``POST /api/public/otel/v1/traces``
which accepts standard OpenTelemetry spans from any language SDK.

This route remains functional as a compatibility adapter for existing
``TraceTracker`` consumers. New integrations should use OTLP instead.

Accepts arrays of events in a single request for improved throughput.
"""

from typing import cast

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlmodel import Session, select

from ..auth.deps import require_api_key_scope
from ..db import begin_immediate, get_session
from ..models.db import AgentTaskRunDB, LoggedCallDB, RunDB
from ..models.schemas import (
    BatchIngestionRequest,
    IngestionResponse,
    IngestionError,
)
from ..services.demo_workspace import require_project_not_demo
from ..services.ingestion import (
    process_score_create,
)
from ..services.legacy_adapter import (
    ingest_run_create_to_canonical,
    ingest_call_create_to_canonical,
    ingest_call_update_to_canonical,
)
from ..services.project_memberships import (
    authorize_project_request,
    first_authorized_candidate_project,
)
from ..services.run_events import emit_task_run_trace_claimed
from ..services.trace_ownership import claim_trace

router = APIRouter()


@router.post("/api/v1/ingestion", response_model=IngestionResponse)
async def batch_ingestion(
    request: Request,
    payload: BatchIngestionRequest,
    session: Session = Depends(get_session),
    _: object = Depends(require_api_key_scope("full", "ingest")),
):
    """
    Batch ingestion endpoint.

    Processes multiple events efficiently in a single request:
    - run-create: Create or update a run
    - call-create: Create a new logged call (observation/span)
    - call-update: Update an existing logged call (e.g., with output/timing)

    Returns success count and error details for any failed events.
    One failed event doesn't fail the entire batch.
    """
    # Ingest guardrails — BEFORE the per-event loop (the loop's
    # except-per-event would swallow enforcement into 200-with-errors).
    from ..services.ingest_quota import enforce_ingest_guardrails, record_ingest_usage

    enforce_ingest_guardrails(request, session, pending_spans=len(payload.batch))

    # The per-event loop reads (authorization, run/call lookups) and writes
    # inside one transaction that commits once below; take SQLite's write
    # lock first so a concurrent projection commit cannot make the batch's
    # writes fail instantly with SQLITE_BUSY_SNAPSHOT.
    begin_immediate(session)

    _validate_service_token_batch(request, payload)

    processed = 0
    errors: list[IngestionError] = []

    for event in payload.batch:
        try:
            if event.type == "run-create":
                project = authorized_ingestion_project(
                    request, session, _declared_project(event.body)
                )
                _claim_task_run_trace(request, session, event.body)
                ingest_run_create_to_canonical(event.body, session, project)
                processed += 1
            elif event.type == "call-create":
                project = authorized_ingestion_project(
                    request, session, _declared_project(event.body)
                )
                ingest_call_create_to_canonical(event.body, session, project)
                processed += 1
            elif event.type == "call-update":
                project = authorized_ingestion_project(
                    request, session, _declared_project(event.body)
                )
                ingest_call_update_to_canonical(event.body, session, project)
                processed += 1
            elif event.type == "score-create":
                project = authorized_score_project(
                    request,
                    session,
                    trace_id=_optional_str(event.body.get("trace_id")),
                    observation_id=_optional_str(event.body.get("observation_id")),
                )
                await process_score_create(event.body, session, project)
                processed += 1
            else:
                errors.append(
                    IngestionError(
                        event_id=event.id, error=f"Unknown event type: {event.type}"
                    )
                )
        except Exception as e:
            errors.append(IngestionError(event_id=event.id, error=str(e)))

    session.commit()

    record_ingest_usage(
        session,
        getattr(request.state, "api_key_id", None),
        spans=processed,
        bytes_=0,
    )
    return IngestionResponse(processed=processed, errors=errors)


def _optional_str(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _declared_project(body: dict[str, object]) -> str | None:
    """The Project an event body claims to target, if any.

    A declared Project narrows the write; it never authorizes it.
    """
    return _optional_str(body.get("project"))


def authorized_ingestion_project(
    request: Request,
    session: Session,
    declared: str | None,
) -> str:
    """Resolve the Project an ingestion event may write.

    - API key / service / Attempt token: exactly the credential's bound
      Project. A body Project that disagrees is rejected; an absent body
      Project defaults to the binding (so events that carry no Project
      field land in the key's Project).
    - Session: the declared Project (or ``default``) must be authorized at
      member role — development-profile open behavior is preserved by
      ``authorize_project_request``. The demo Project is rejected first:
      its authorization returns a synthetic viewer without honoring the
      role floor, so without the guard every session caller could write
      into the read-only demo.
    """
    auth_method = getattr(request.state, "auth_method", None)
    if auth_method in ("api_key", "service_token", "attempt_token"):
        credential_project = getattr(request.state, "project", None)
        if not isinstance(credential_project, str) or not credential_project:
            raise HTTPException(status_code=403, detail="Invalid credential context")
        if declared is not None and declared != credential_project:
            raise HTTPException(status_code=403, detail="Project mismatch")
        return credential_project

    target = declared if declared is not None else "default"
    require_project_not_demo(target)
    _ = authorize_project_request(request, session, target, minimum_role="member")
    return target


def authorized_score_project(
    request: Request,
    session: Session,
    *,
    trace_id: str | None,
    observation_id: str | None,
) -> str:
    """Resolve the Project a score-create event may write to.

    Credential callers are confined to the bound Project (the processor
    verifies the target exists inside it). Sessions must be a member of a
    Project that actually owns the target; OTel ids can collide across
    Projects, so every owner is a candidate. No authorized owner → opaque
    not-found.
    """
    auth_method = getattr(request.state, "auth_method", None)
    if auth_method in ("api_key", "service_token", "attempt_token"):
        credential_project = getattr(request.state, "project", None)
        if not isinstance(credential_project, str) or not credential_project:
            raise HTTPException(status_code=403, detail="Invalid credential context")
        return credential_project

    return first_authorized_candidate_project(
        request,
        session,
        _score_target_projects(
            session, trace_id=trace_id, observation_id=observation_id
        ),
        not_found_detail="Score target not found",
    )


def _score_target_projects(
    session: Session,
    *,
    trace_id: str | None,
    observation_id: str | None,
) -> list[str]:
    """Projects that own the score target (public OTel ids may collide)."""
    if observation_id:
        calls = session.exec(
            select(LoggedCallDB).where(LoggedCallDB.id == observation_id)
        ).all()
        return [call.project for call in calls]
    if trace_id:
        runs = session.exec(select(RunDB).where(RunDB.id == trace_id)).all()
        return [run.project for run in runs]
    raise ValueError("score-create event requires trace_id or observation_id")


def _validate_service_token_batch(
    request: Request,
    payload: BatchIngestionRequest,
) -> None:
    if getattr(request.state, "auth_method", None) != "service_token":
        return

    project = getattr(request.state, "project", None)
    service_task_run_id = getattr(request.state, "service_task_run_id", None)
    if not isinstance(project, str) or not isinstance(service_task_run_id, str):
        raise HTTPException(status_code=403, detail="Invalid service token context")

    for event in payload.batch:
        if event.type in {"run-create", "call-create"}:
            event_project = event.body.get("project")
            if not isinstance(event_project, str) or event_project != project:
                raise HTTPException(
                    status_code=403,
                    detail="Service token project mismatch",
                )

        if event.type == "run-create":
            run_metadata = event.body.get("run_metadata")
            typed_run_metadata = (
                cast(dict[str, object], run_metadata)
                if isinstance(run_metadata, dict)
                else {}
            )
            if typed_run_metadata.get(
                "agent_task_run_id"
            ) != service_task_run_id:
                raise HTTPException(
                    status_code=403,
                    detail="Service token task run mismatch",
                )


def _claim_task_run_trace(
    request: Request,
    session: Session,
    body: dict[str, object],
) -> None:
    """Atomically reserve the task run's single trace ID before ingestion.

    Extracts the service-token task-run context from the request and the
    trace id from the run-create body, then delegates the atomic claim and
    invariant check to :func:`trace_ownership.claim_trace`. Publishes a
    ``task_run.trace_claimed`` run event so the dashboard can open the live
    trace stream while the task is still executing.
    """
    task_run_id = getattr(request.state, "service_task_run_id", None)
    if not isinstance(task_run_id, str):
        return

    trace_id = body.get("id")
    if not isinstance(trace_id, str):
        raise ValueError("Task trace run-create event is missing an ID")

    # Capture state before the claim: claim_trace() calls session.expire_all(),
    # which would force a lazy reload on later access. We also use this to
    # skip the event on the no-op idempotent re-claim (same trace id) so we
    # only notify subscribers the first time a run is linked to its trace.
    existing = session.get(AgentTaskRunDB, task_run_id)
    batch_run_id = existing.batch_run_id if existing is not None else None
    already_claimed = existing is not None and existing.trace_run_id == trace_id

    claim_trace(session, task_run_id, trace_id)

    if already_claimed:
        return

    project = getattr(request.state, "project", None)
    if isinstance(project, str):
        emit_task_run_trace_claimed(
            project=project,
            task_run_id=task_run_id,
            trace_run_id=trace_id,
            batch_run_id=batch_run_id,
        )
