"""Scene tests: failure grouping through the app.

Covers the spend contract (off by default, key required to enable, refresh
refused while disabled), the write-only key, and the pipeline end to end with
stubbed model callers, including the summary cache (a second refresh re-bills
no summaries for unchanged runs).
"""

# pyright: reportAny=false, reportMissingParameterType=false, reportUnknownParameterType=false
# pyright: reportUnusedCallResult=false, reportAttributeAccessIssue=false
# pyright: reportUnknownArgumentType=false, reportUnknownMemberType=false, reportUnknownVariableType=false
# pyright: reportExplicitAny=false, reportImplicitOverride=false, reportUnusedParameter=false

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi.testclient import TestClient
from sqlmodel import Session

import apo.services.failure_grouping as fg
from apo.models.db import (
    AgentTaskBatchRunDB,
    AgentTaskCheckReportDB,
    AgentTaskRunDB,
    ProjectDB,
    ProjectMembershipDB,
    UserDB,
)

NOW = datetime.now(timezone.utc)
SETTINGS = "/v1/projects/p1/failure-grouping/settings"
PREVIEW = "/v1/projects/p1/failure-grouping/preview"
REFRESH = "/v1/projects/p1/failure-grouping/refresh"
STATE = "/v1/projects/p1/failure-grouping"


def _seed(session: Session) -> None:
    if not session.get(UserDB, "u1"):
        session.add(UserDB(id="u1", email="u1@test.com", name="U1", password_hash="x"))
    if not session.get(ProjectDB, "p1"):
        session.add(ProjectDB(id="p1", name="P1", created_by="u1"))
        session.flush()
        session.add(
            ProjectMembershipDB(
                project_id="p1", user_id="u1", role="owner", created_at=NOW, updated_at=NOW
            )
        )
        session.commit()


def _seed_failed_run(
    session: Session,
    run_id: str,
    *,
    failed_checks: list[dict[str, Any]] | None = None,
    status: str = "failed",
    completed_at: datetime | None = None,
    batch_id: str | None = None,
) -> None:
    ts = completed_at or (NOW - timedelta(hours=1))
    bid = batch_id or f"batch-{run_id}"
    if not session.get(AgentTaskBatchRunDB, bid):
        session.add(
            AgentTaskBatchRunDB(
                id=bid, project="p1", selection_type="task", status="completed",
                created_at=ts - timedelta(minutes=10),
            )
        )
        session.flush()
    session.add(
        AgentTaskRunDB(
            id=run_id,
            batch_run_id=bid,
            task_id="family/task-a",
            task_path="/family/task-a",
            status=status,
            pass_result=False if status == "failed" else None,
            started_at=ts - timedelta(minutes=5),
            completed_at=ts,
            failed_checks=len(failed_checks or []),
            total_checks=4,
        )
    )
    session.flush()
    if failed_checks:
        session.add(
            AgentTaskCheckReportDB(
                run_id=run_id,
                value_json=[
                    {"name": c["name"], "instruction": "i", "pass": False,
                     "reasoning": c["reasoning"], "expected": "e", "received": "r"}
                    for c in failed_checks
                ],
                created_at=ts,
            )
        )
    session.commit()


def _seed_runs(session: Session, *, completed_at: datetime | None = None) -> None:
    """Two runs share one behavior (cluster); two are each unique (outliers)."""
    _seed_failed_run(session, "r-a1", completed_at=completed_at, failed_checks=[{"name": "final-answer",
        "reasoning": "no final answer submitted"}])
    _seed_failed_run(session, "r-a2", completed_at=completed_at, failed_checks=[{"name": "final-answer",
        "reasoning": "no final answer submitted"}])
    _seed_failed_run(session, "r-b1", completed_at=completed_at, failed_checks=[{"name": "totals",
        "reasoning": "totals miscalculated"}])
    _seed_failed_run(session, "r-b2", completed_at=completed_at, failed_checks=[{"name": "fields",
        "reasoning": "required fields omitted"}])


class StubModels:
    """Deterministic callers: same-shape failures converge, others stay apart."""

    def __init__(self) -> None:
        self.summary_calls = 0
        self.naming_calls = 0

    def chat(self, base_url: str, api_key: str, model: str, system: str, user: str) -> str:
        if "name clusters" in system:
            self.naming_calls += 1
            return '{"name": "Never answers", "description": "computed but never submitted"}'
        self.summary_calls += 1
        if "no final answer submitted" in user:
            return "agent repeatedly computed results but never submitted a final answer"
        if "totals miscalculated" in user:
            return "agent reported totals that disagree with the source data"
        return "agent omitted required fields from its report"

    def embed(self, base_url: str, api_key: str, model: str, texts: list[str]) -> list[list[float]]:
        vectors = []
        for text in texts:
            if "never submitted" in text:
                vectors.append([1.0, 0.0, 0.0])
            elif "totals that disagree" in text:
                vectors.append([0.0, 1.0, 0.0])
            else:
                vectors.append([0.0, 0.0, 1.0])
        return vectors


def _point_background_task_at_test_db(monkeypatch: Any) -> None:
    """The refresh background task opens apo.db.engine; point it at the
    test's in-memory engine (conftest) so it sees the seeded rows."""
    from tests.conftest import engine as test_engine
    import apo.db as apo_db

    monkeypatch.setattr(apo_db, "engine", test_engine)


def _enable(client: TestClient) -> None:
    response = client.put(
        SETTINGS,
        json={"api_key": "sk-test", "enabled": True, "base_url": "http://stub"},
    )
    assert response.status_code == 200, response.text


class TestSpendContract:
    def test_enable_without_key_is_422(self, client: TestClient, session: Session) -> None:
        _seed(session)
        response = client.put(SETTINGS, json={"enabled": True})
        assert response.status_code == 422

    def test_key_is_write_only(self, make_authed_client: Any, session: Session) -> None:
        _seed(session)
        authed = make_authed_client("u1", session)
        _enable(authed)
        payload = authed.get(SETTINGS).json()
        assert payload["has_key"] is True
        assert payload["enabled"] is True
        assert "api_key" not in payload
        assert "sk-test" not in str(payload)

    def test_refresh_refused_while_disabled(self, client: TestClient, session: Session) -> None:
        _seed(session)
        response = client.put(SETTINGS, json={"api_key": "sk-test"})
        assert response.status_code == 200
        assert client.post(REFRESH).status_code == 422

    def test_member_can_read_and_configure(self, make_authed_client: Any, session: Session) -> None:
        _seed(session)
        session.add(UserDB(id="u2", email="u2@test.com", name="U2", password_hash="x"))
        session.flush()
        session.add(
            ProjectMembershipDB(
                project_id="p1", user_id="u2", role="member", created_at=NOW, updated_at=NOW
            )
        )
        session.commit()
        other = make_authed_client("u2", session)
        assert other.get(SETTINGS).status_code == 200
        assert other.put(SETTINGS, json={"enabled": False}).status_code == 200


def test_non_member_denied_all_failure_grouping_routes(
    make_authed_client: Any, session: Session
) -> None:
    """A user outside project p1 cannot read, configure, preview, or refresh it."""
    _seed(session)
    session.add(UserDB(id="u-outsider", email="out@test.com", name="Out", password_hash="x"))
    session.commit()
    outsider = make_authed_client("u-outsider", session)
    assert outsider.get(SETTINGS).status_code == 403
    assert outsider.put(SETTINGS, json={"api_key": "sk-x", "enabled": True}).status_code == 403
    assert outsider.post(PREVIEW, json={"last": 10}).status_code == 403
    assert outsider.post(REFRESH, json={"last": 10}).status_code == 403
    assert outsider.get(STATE).status_code == 403


class TestRefresh:
    def test_plain_refresh_skips_old_runs_before_enabled_at(
        self, monkeypatch: Any, make_authed_client: Any, session: Session
    ) -> None:
        _seed(session)
        _seed_runs(session, completed_at=NOW - timedelta(hours=2))
        stub = StubModels()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable(authed)

        response = authed.post(REFRESH)
        assert response.status_code == 202, response.text
        state = authed.get(STATE).json()
        assert state["status"] == "ready"
        assert state["result"]["groups"] == []
        assert state["result"]["outliers"] == []
        assert stub.summary_calls == 0

    def test_explicit_backfill_and_preview_with_stubbed_models(
        self, monkeypatch: Any, make_authed_client: Any, session: Session
    ) -> None:
        _seed(session)
        _seed_runs(session, completed_at=NOW - timedelta(hours=2))
        stub = StubModels()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable(authed)

        # Dry-run preview spends zero model calls.
        preview = authed.post(PREVIEW, json={"last": 10})
        assert preview.status_code == 200, preview.text
        assert preview.json()["matched_runs"] == 4
        assert preview.json()["cached_runs"] == 0
        assert preview.json()["uncached_runs"] == 4
        assert stub.summary_calls == 0

        response = authed.post(REFRESH, json={"last": 10})
        assert response.status_code == 202, response.text
        state = authed.get(STATE).json()
        assert state["status"] == "ready", state
        assert state["result"]["groups"][0]["name"] == "Never answers"
        member_ids = {run["run_id"] for run in state["result"]["groups"][0]["runs"]}
        assert member_ids == {"r-a1", "r-a2"}
        assert set(state["result"]["outliers"]) == {"r-b1", "r-b2"}
        assert stub.summary_calls == 3  # r-a1 and r-a2 share one input, deduped by the cache

        # Preview after backfill shows every run is now cached.
        after_preview = authed.post(PREVIEW, json={"last": 10}).json()
        assert after_preview["cached_runs"] == 4
        assert after_preview["uncached_runs"] == 0

    def test_backfill_by_batch_run_ids_and_limit(
        self, make_authed_client: Any, session: Session
    ) -> None:
        _seed(session)
        _seed_failed_run(session, "r-1", batch_id="batch-x", completed_at=NOW - timedelta(days=5))
        _seed_failed_run(session, "r-2", batch_id="batch-x", completed_at=NOW - timedelta(days=4))
        _seed_failed_run(session, "r-3", batch_id="batch-y", completed_at=NOW - timedelta(days=3))
        authed = make_authed_client("u1", session)
        _enable(authed)

        by_batch = authed.post(PREVIEW, json={"batch_id": "batch-x"}).json()
        assert by_batch["matched_runs"] == 2
        assert by_batch["truncated"] is False

        by_runs = authed.post(PREVIEW, json={"run_ids": ["r-1", "r-3"]}).json()
        assert by_runs["matched_runs"] == 2

        capped = authed.post(PREVIEW, json={"last": 10, "limit": 2}).json()
        assert capped["matched_runs"] == 2
        assert capped["truncated"] is True

    def test_second_refresh_rebills_no_summaries(
        self, monkeypatch: Any, make_authed_client: Any, session: Session
    ) -> None:
        _seed(session)
        _seed_runs(session, completed_at=NOW - timedelta(hours=2))
        stub = StubModels()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable(authed)
        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        assert stub.summary_calls == 3

        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        assert stub.summary_calls == 3
        assert stub.naming_calls == 2
        assert authed.get(STATE).json()["status"] == "ready"


class TestAutoIngest:
    def test_skips_old_runs_and_assigns_new_matching_run_without_renaming(
        self, monkeypatch: Any, make_authed_client: Any, session: Session
    ) -> None:
        _seed(session)
        _seed_runs(session, completed_at=NOW - timedelta(hours=2))
        stub = StubModels()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable(authed)

        # Backfill initial groups so "Never answers" exists with r-a1, r-a2.
        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        assert stub.naming_calls == 1

        # An old run from before enabled_at is ignored by auto-ingest.
        _seed_failed_run(
            session,
            "r-old",
            completed_at=NOW - timedelta(days=2),
            failed_checks=[{"name": "final-answer", "reasoning": "no final answer submitted"}],
        )
        assert fg.ingest_failed_run(session, "p1", "r-old", chat=stub.chat, embed=stub.embed) is None

        # A new run after enabled_at matching "Never answers" is assigned online with 0 naming calls.
        _seed_failed_run(
            session,
            "r-new-match",
            completed_at=datetime.now(timezone.utc) + timedelta(seconds=5),
            failed_checks=[{"name": "final-answer", "reasoning": "no final answer submitted"}],
        )
        state = fg.ingest_failed_run(session, "p1", "r-new-match", chat=stub.chat, embed=stub.embed)
        assert state is not None
        assert stub.naming_calls == 1  # online assignment never re-names clusters
        payload = authed.get(STATE).json()
        member_ids = {run["run_id"] for run in payload["result"]["groups"][0]["runs"]}
        assert member_ids == {"r-a1", "r-a2", "r-new-match"}

    def test_unmatched_new_runs_recluster_at_threshold(
        self, monkeypatch: Any, make_authed_client: Any, session: Session
    ) -> None:
        _seed(session)
        stub = StubModels()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        authed = make_authed_client("u1", session)
        _enable(authed)

        future = datetime.now(timezone.utc) + timedelta(seconds=10)
        _seed_failed_run(
            session,
            "r-u1",
            completed_at=future,
            failed_checks=[{"name": "final-answer", "reasoning": "no final answer submitted"}],
        )
        _seed_failed_run(
            session,
            "r-u2",
            completed_at=future + timedelta(seconds=1),
            failed_checks=[{"name": "final-answer", "reasoning": "no final answer submitted"}],
        )

        # First unmatched run stays in outliers; no cluster fit yet.
        fg.ingest_failed_run(
            session, "p1", "r-u1", chat=stub.chat, embed=stub.embed, recluster_threshold=2
        )
        mid = authed.get(STATE).json()
        assert mid["result"]["groups"] == []
        assert mid["result"]["outliers"] == ["r-u1"]
        assert stub.naming_calls == 0

        # Second unmatched run hits threshold=2 and triggers automatic re-cluster.
        fg.ingest_failed_run(
            session, "p1", "r-u2", chat=stub.chat, embed=stub.embed, recluster_threshold=2
        )
        final = authed.get(STATE).json()
        assert len(final["result"]["groups"]) == 1
        assert final["result"]["groups"][0]["name"] == "Never answers"
        assert {r["run_id"] for r in final["result"]["groups"][0]["runs"]} == {"r-u1", "r-u2"}
        assert stub.naming_calls == 1
