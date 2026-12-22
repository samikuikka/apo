# pyright: reportAny=false, reportCallIssue=false, reportMissingParameterType=false, reportUnknownArgumentType=false, reportUnknownMemberType=false, reportUnknownParameterType=false, reportUnknownVariableType=false, reportUntypedFunctionDecorator=false, reportUnusedCallResult=false

"""A trace's previous/next are the rows above and below it in the run list
that the same filters and sort produce."""

from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from apo.models import RunDB
from apo.models.db import AgentTaskBatchRunDB, AgentTaskRunDB

NOW = datetime(2026, 12, 1, tzinfo=timezone.utc)


def _create_run(
    session: Session,
    run_id: str,
    minutes_ago: int = 0,
    duration_ms: int | None = None,
    call_count: int = 1,
    task_id: str | None = None,
    project: str = "p",
) -> None:
    session.add(
        RunDB(
            id=run_id,
            project=project,
            created_at=NOW - timedelta(minutes=minutes_ago),
            duration_ms=duration_ms,
            call_count=call_count,
            task_id=task_id,
        )
    )


def _listed(client: TestClient, query: str) -> list[str]:
    response = client.get(f"/v1/runs?project=p&page_size=100&{query}")
    assert response.status_code == 200
    return [row["id"] for row in response.json()["data"]]


def _adjacent(client: TestClient, run_id: str, query: str = "") -> tuple[str | None, str | None]:
    response = client.get(f"/v1/runs/{run_id}/adjacent?project=p&{query}")
    assert response.status_code == 200
    data = response.json()
    return data["prev_id"], data["next_id"]


def _assert_walk_matches_list(client: TestClient, query: str) -> list[str]:
    listed = _listed(client, query)
    for index, run_id in enumerate(listed):
        above = listed[index - 1] if index > 0 else None
        below = listed[index + 1] if index + 1 < len(listed) else None
        assert _adjacent(client, run_id, query) == (above, below), (query, run_id)
    return listed


def test_default_order_is_newest_first(client: TestClient, session: Session):
    _create_run(session, "old", minutes_ago=2)
    _create_run(session, "mid", minutes_ago=1)
    _create_run(session, "new")
    session.commit()

    assert _adjacent(client, "mid") == ("new", "old")
    assert _adjacent(client, "new") == (None, "mid")
    assert _adjacent(client, "old") == ("mid", None)


def test_single_run_has_no_neighbours(client: TestClient, session: Session):
    _create_run(session, "only")
    session.commit()

    assert _adjacent(client, "only") == (None, None)


@pytest.mark.parametrize("sort_by", ["created_at", "duration_ms", "call_count", "nonsense"])
@pytest.mark.parametrize("sort_order", ["asc", "desc"])
def test_walk_matches_the_list_for_every_sort(
    client: TestClient, session: Session, sort_by: str, sort_order: str
):
    # Equal sort values and missing durations are the rows a plain
    # "greater than the current value" lookup skips.
    _create_run(session, "a", minutes_ago=5, duration_ms=100, call_count=3)
    _create_run(session, "b", minutes_ago=4, duration_ms=100, call_count=3)
    _create_run(session, "c", minutes_ago=4, duration_ms=None, call_count=1)
    _create_run(session, "d", minutes_ago=3, duration_ms=None, call_count=3)
    _create_run(session, "e", minutes_ago=1, duration_ms=900, call_count=7)
    session.commit()

    listed = _assert_walk_matches_list(client, f"sort_by={sort_by}&sort_order={sort_order}")

    assert sorted(listed) == ["a", "b", "c", "d", "e"]


def test_walk_stays_inside_the_filters(client: TestClient, session: Session):
    _create_run(session, "t1-old", minutes_ago=4, task_id="chat/one")
    _create_run(session, "other", minutes_ago=3, task_id="chat/two")
    _create_run(session, "t1-mid", minutes_ago=2, task_id="chat/one")
    _create_run(session, "untasked", minutes_ago=1)
    _create_run(session, "t1-new", task_id="chat/one")
    session.commit()

    listed = _assert_walk_matches_list(client, "task_id=chat/one")

    assert listed == ["t1-new", "t1-mid", "t1-old"]
    assert _adjacent(client, "t1-mid") == ("untasked", "other")


def test_trace_outside_the_filters_gets_the_rows_it_would_sit_between(
    client: TestClient, session: Session
):
    _create_run(session, "t1-old", minutes_ago=2, task_id="chat/one")
    _create_run(session, "other", minutes_ago=1, task_id="chat/two")
    _create_run(session, "t1-new", task_id="chat/one")
    session.commit()

    assert _adjacent(client, "other", "task_id=chat/one") == ("t1-new", "t1-old")


def test_walk_stays_inside_repeated_label_filters(
    client: TestClient, session: Session
):
    _create_run(session, "prod-new", minutes_ago=1)
    _create_run(session, "unlabelled", minutes_ago=2)
    _create_run(session, "prod-old", minutes_ago=3)
    session.add(
        AgentTaskBatchRunDB(
            id="batch",
            project="p",
            selection_type="caller-task",
            environment="default",
            run_metadata={
                "trigger": {"source": "api"},
                "labels": {
                    "customer": {"id": "acme", "name": "Acme"},
                    "team": {"id": "core", "name": "Core"},
                },
            },
            status="completed",
            total_tasks=2,
            created_at=NOW,
        )
    )
    for run_id in ("prod-new", "prod-old"):
        session.add(
            AgentTaskRunDB(
                id=f"task-{run_id}",
                batch_run_id="batch",
                task_id="chat/one",
                task_path="chat/one",
                status="passed",
                pass_result=True,
                trace_run_id=run_id,
                started_at=NOW,
                completed_at=NOW,
            )
        )
    session.commit()

    listed = _assert_walk_matches_list(client, "label=customer:acme&label=team:core")

    assert listed == ["prod-new", "prod-old"]
    assert _adjacent(client, "unlabelled", "label=customer:acme&label=team:core") == (
        "prod-new",
        "prod-old",
    )


def test_nonexistent_run_returns_404(client: TestClient):
    response = client.get("/v1/runs/nonexistent/adjacent?project=p")

    assert response.status_code == 404


def test_invalid_span_filter_is_rejected_like_the_list(client: TestClient, session: Session):
    _create_run(session, "r1")
    session.commit()

    response = client.get("/v1/runs/r1/adjacent?project=p&span_filter=not-json")

    assert response.status_code == 400
