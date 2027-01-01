from __future__ import annotations

import json
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from typing import Protocol, cast, final

import httpx
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlmodel import Session

import apo.services.failure_grouping as fg
from apo.services.failure_grouping.types import loads_json
from apo.models.db import (
    AgentTaskBatchRunDB,
    AgentTaskCheckReportDB,
    AgentTaskRunDB,
    FailureGroupingSettingsDB,
    FailureGroupingStateDB,
    OtlpSpanDB,
    ProjectDB,
    ProjectMembershipDB,
    UserDB,
)
from apo.services.project_deletion import delete_project_data

MakeAuthedClient = Callable[[str, Session], TestClient]


class MonkeyPatchLike(Protocol):
    def setattr(self, target: object, name: str, value: object) -> None: ...


NOW = datetime.now(timezone.utc)
SETTINGS = "/v1/projects/p1/failure-grouping/settings"
PREVIEW = "/v1/projects/p1/failure-grouping/preview"
REFRESH = "/v1/projects/p1/failure-grouping/refresh"
STATE = "/v1/projects/p1/failure-grouping"


def _json_dict(response: httpx.Response) -> dict[str, object]:
    raw = cast("object", response.json())
    assert isinstance(raw, dict)
    return cast("dict[str, object]", raw)


def _as_dict(value: object) -> dict[str, object]:
    assert isinstance(value, dict)
    return cast("dict[str, object]", value)


def _as_list(value: object) -> list[object]:
    assert isinstance(value, list)
    return cast("list[object]", value)


def _seed(session: Session) -> None:
    if not session.get(UserDB, "u1"):
        session.add(UserDB(id="u1", email="u1@test.com", name="U1", password_hash="x"))
    if not session.get(ProjectDB, "p1"):
        session.add(ProjectDB(id="p1", name="P1", created_by="u1"))
        session.flush()
        session.add(
            ProjectMembershipDB(
                project_id="p1",
                user_id="u1",
                role="owner",
                created_at=NOW,
                updated_at=NOW,
            )
        )
        session.commit()


def _seed_failed_run(
    session: Session,
    run_id: str,
    *,
    failed_checks: list[dict[str, str]] | None = None,
    status: str = "failed",
    completed_at: datetime | None = None,
    batch_id: str | None = None,
    trace_run_id: str | None = None,
) -> None:
    ts = completed_at or (NOW - timedelta(hours=1))
    bid = batch_id or f"batch-{run_id}"
    if not session.get(AgentTaskBatchRunDB, bid):
        session.add(
            AgentTaskBatchRunDB(
                id=bid,
                project="p1",
                selection_type="task",
                status="completed",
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
            trace_run_id=trace_run_id,
        )
    )
    session.flush()
    if failed_checks:
        session.add(
            AgentTaskCheckReportDB(
                run_id=run_id,
                value_json=[
                    {
                        "name": c["name"],
                        "instruction": "i",
                        "pass": False,
                        "reasoning": c["reasoning"],
                        "expected": "e",
                        "received": "r",
                    }
                    for c in failed_checks
                ],
                created_at=ts,
            )
        )
    session.commit()


def _seed_runs(session: Session, *, completed_at: datetime | None = None) -> None:
    _seed_failed_run(
        session,
        "r-a1",
        completed_at=completed_at,
        failed_checks=[{"name": "final-answer", "reasoning": "no final answer submitted"}],
    )
    _seed_failed_run(
        session,
        "r-a2",
        completed_at=completed_at,
        failed_checks=[{"name": "final-answer", "reasoning": "no final answer submitted"}],
    )
    _seed_failed_run(
        session,
        "r-b1",
        completed_at=completed_at,
        failed_checks=[{"name": "totals", "reasoning": "totals miscalculated"}],
    )
    _seed_failed_run(
        session,
        "r-b2",
        completed_at=completed_at,
        failed_checks=[{"name": "fields", "reasoning": "required fields omitted"}],
    )


@final
class StubModels:
    def __init__(self) -> None:
        self.summary_calls = 0
        self.embed_calls = 0
        self.naming_calls = 0
        self.naming_payloads: list[dict[str, object]] = []
        self.seen_inputs: list[str] = []

    def chat(
        self, base_url: str, api_key: str, model: str, system: str, user: str
    ) -> str:
        _ = (base_url, api_key, model)
        if "name clusters" in system:
            self.naming_calls += 1
            raw = loads_json(user)
            if isinstance(raw, dict):
                self.naming_payloads.append(cast("dict[str, object]", raw))
            return '{"name": "Never answers", "description": "computed but never submitted"}'
        self.summary_calls += 1
        self.seen_inputs.append(user)
        if "no final answer submitted" in user:
            return "agent repeatedly computed results but never submitted a final answer"
        if "totals miscalculated" in user:
            return "agent reported totals that disagree with the source data"
        return "agent omitted required fields from its report"

    def embed(
        self, base_url: str, api_key: str, model: str, texts: list[str]
    ) -> list[list[float]]:
        _ = (base_url, api_key)
        self.embed_calls += 1
        dims = 4 if model == "alt-embed" else 3
        vectors: list[list[float]] = []
        for text in texts:
            if "never submitted" in text:
                base = [1.0, 0.0, 0.0]
            elif "totals that disagree" in text:
                base = [0.0, 1.0, 0.0]
            else:
                base = [0.0, 0.0, 1.0]
            vectors.append(base + ([0.0] if dims == 4 else []))
        return vectors


def _point_background_task_at_test_db(monkeypatch: MonkeyPatchLike) -> None:
    """The refresh background task opens apo.db.engine; point it at the
    test's in-memory engine (conftest) so it sees the seeded rows."""
    import apo.db as apo_db
    from tests.conftest import engine as test_engine

    monkeypatch.setattr(apo_db, "engine", test_engine)


def _enable(client: TestClient) -> None:
    response = client.put(
        SETTINGS,
        json={"api_key": "sk-test", "enabled": True, "base_url": "http://stub/"},
    )
    assert response.status_code == 200, response.text


class TestSpendContract:
    def test_enable_without_key_is_422(
        self, client: TestClient, session: Session
    ) -> None:
        _seed(session)
        response = client.put(SETTINGS, json={"enabled": True})
        assert response.status_code == 422

    def test_whitespace_key_and_invalid_settings_rejected(
        self, client: TestClient, session: Session
    ) -> None:
        _seed(session)
        assert client.put(SETTINGS, json={"api_key": "   ", "enabled": True}).status_code == 422
        assert client.put(SETTINGS, json={"base_url": "ftp://example.com"}).status_code == 422
        assert client.put(SETTINGS, json={"base_url": "   "}).status_code == 422
        assert client.put(SETTINGS, json={"summary_model": "   "}).status_code == 422

        saved = client.put(
            SETTINGS,
            json={"api_key": " sk-test ", "enabled": True, "base_url": "http://stub/"},
        )
        assert saved.status_code == 200
        assert _json_dict(saved)["base_url"] == "http://stub"

    def test_key_is_write_only(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        authed = make_authed_client("u1", session)
        _enable(authed)
        payload = _json_dict(authed.get(SETTINGS))
        assert payload["has_key"] is True
        assert payload["enabled"] is True
        assert "api_key" not in payload
        assert "sk-test" not in str(payload)

    def test_refresh_refused_while_disabled(
        self, client: TestClient, session: Session
    ) -> None:
        _seed(session)
        response = client.put(SETTINGS, json={"api_key": "sk-test"})
        assert response.status_code == 200
        assert client.post(REFRESH).status_code == 422

    def test_member_can_read_and_configure(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        session.add(UserDB(id="u2", email="u2@test.com", name="U2", password_hash="x"))
        session.flush()
        session.add(
            ProjectMembershipDB(
                project_id="p1",
                user_id="u2",
                role="member",
                created_at=NOW,
                updated_at=NOW,
            )
        )
        session.commit()
        other = make_authed_client("u2", session)
        assert other.get(SETTINGS).status_code == 200
        assert other.put(SETTINGS, json={"enabled": False}).status_code == 200


def test_non_member_denied_all_failure_grouping_routes(
    make_authed_client: MakeAuthedClient, session: Session
) -> None:
    _seed(session)
    session.add(
        UserDB(id="u-outsider", email="out@test.com", name="Out", password_hash="x")
    )
    session.commit()
    outsider = make_authed_client("u-outsider", session)
    assert outsider.get(SETTINGS).status_code == 403
    assert outsider.put(SETTINGS, json={"api_key": "sk-x", "enabled": True}).status_code == 403
    assert outsider.post(PREVIEW, json={"last": 10}).status_code == 403
    assert outsider.post(REFRESH, json={"last": 10}).status_code == 403
    assert outsider.get(STATE).status_code == 403
    resolutions = "/v1/projects/p1/failure-grouping/resolutions"
    assert outsider.post(resolutions, json={"group_name": "x"}).status_code == 403
    assert outsider.delete(f"{resolutions}/res_x").status_code == 403


def test_demo_project_rejects_failure_grouping_writes(
    make_authed_client: MakeAuthedClient, session: Session
) -> None:
    # The demo authorizes everyone as a viewer without honoring the
    # member floor, so the write guard must be the demo check itself.
    authed = make_authed_client("u-anyone", session)
    demo_settings = "/v1/projects/demo/failure-grouping/settings"
    assert authed.get(demo_settings).status_code == 200
    response = authed.put(
        demo_settings, json={"api_key": "sk-test", "enabled": True}
    )
    assert response.status_code == 403
    assert session.get(FailureGroupingSettingsDB, "demo") is None
    demo_refresh = "/v1/projects/demo/failure-grouping/refresh"
    assert authed.post(demo_refresh, json={"last": 10}).status_code == 403
    demo_resolutions = "/v1/projects/demo/failure-grouping/resolutions"
    assert (
        authed.post(demo_resolutions, json={"group_name": "x"}).status_code == 403
    )
    assert authed.delete(f"{demo_resolutions}/res_x").status_code == 403


class TestRefresh:
    def test_plain_refresh_skips_old_runs_before_enabled_at(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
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
        state = _json_dict(authed.get(STATE))
        assert state["status"] == "ready"
        result = _as_dict(state["result"])
        assert result["groups"] == []
        assert result["outliers"] == []
        assert result["outlier_runs"] == []
        assert stub.summary_calls == 0

    def test_explicit_backfill_and_preview_with_stubbed_models(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
    ) -> None:
        _seed(session)
        _seed_runs(session, completed_at=NOW - timedelta(hours=2))
        stub = StubModels()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable(authed)

        preview = authed.post(PREVIEW, json={"last": 10})
        assert preview.status_code == 200, preview.text
        preview_body = _json_dict(preview)
        assert preview_body["matched_runs"] == 4
        assert preview_body["cached_runs"] == 0
        assert preview_body["uncached_runs"] == 4
        assert stub.summary_calls == 0

        response = authed.post(REFRESH, json={"last": 10})
        assert response.status_code == 202, response.text
        state = _json_dict(authed.get(STATE))
        assert state["status"] == "ready", state
        result = _as_dict(state["result"])
        groups = _as_list(result["groups"])
        first_group = _as_dict(groups[0])
        assert first_group["name"] == "Never answers"
        member_ids = {_as_dict(run)["run_id"] for run in _as_list(first_group["runs"])}
        assert member_ids == {"r-a1", "r-a2"}
        assert set(cast("list[str]", _as_list(result["outliers"]))) == {"r-b1", "r-b2"}
        outlier_runs = _as_list(result["outlier_runs"])
        assert {_as_dict(run)["run_id"] for run in outlier_runs} == {"r-b1", "r-b2"}
        assert all(_as_dict(run)["status"] == "failed" for run in outlier_runs)
        assert stub.summary_calls == 3  # r-a1 and r-a2 share one input, deduped by the cache

        after_preview = _json_dict(authed.post(PREVIEW, json={"last": 10}))
        assert after_preview["cached_runs"] == 4
        assert after_preview["uncached_runs"] == 0

    def test_backfill_by_batch_run_ids_and_limit(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        _seed_failed_run(
            session, "r-1", batch_id="batch-x", completed_at=NOW - timedelta(days=5)
        )
        _seed_failed_run(
            session, "r-2", batch_id="batch-x", completed_at=NOW - timedelta(days=4)
        )
        _seed_failed_run(
            session, "r-3", batch_id="batch-y", completed_at=NOW - timedelta(days=3)
        )
        authed = make_authed_client("u1", session)
        _enable(authed)

        by_batch = _json_dict(authed.post(PREVIEW, json={"batch_id": "batch-x"}))
        assert by_batch["matched_runs"] == 2
        assert by_batch["truncated"] is False

        by_runs = _json_dict(authed.post(PREVIEW, json={"run_ids": ["r-1", "r-3"]}))
        assert by_runs["matched_runs"] == 2

        capped = _json_dict(authed.post(PREVIEW, json={"last": 10, "limit": 2}))
        assert capped["matched_runs"] == 2
        assert capped["truncated"] is True

    def test_since_with_non_utc_offset_filters_in_utc(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        # The window bounds every scope (default 30 days), so the runs are
        # seeded relative to now; a fixed date ages out of the window.
        base = datetime.now(timezone.utc).replace(microsecond=0)
        _seed_failed_run(session, "r-after", completed_at=base)
        _seed_failed_run(session, "r-before", completed_at=base - timedelta(hours=1))
        authed = make_authed_client("u1", session)
        _enable(authed)

        # 30 minutes before base, expressed with a +02:00 offset: it must
        # filter as its UTC instant, so r-after matches and r-before does not.
        since = (base - timedelta(minutes=30)).astimezone(
            timezone(timedelta(hours=2))
        )
        preview = _json_dict(
            authed.post(PREVIEW, json={"since": since.isoformat()})
        )
        assert preview["matched_runs"] == 1

    def test_second_refresh_rebills_no_summaries(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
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
        assert _json_dict(authed.get(STATE))["status"] == "ready"

    def test_switching_embedding_model_reembeds_without_resummarizing(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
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
        assert stub.embed_calls == 1

        assert authed.put(SETTINGS, json={"embedding_model": "alt-embed"}).status_code == 200
        preview = _json_dict(authed.post(PREVIEW, json={"last": 10}))
        assert preview["cached_runs"] == 0
        assert preview["uncached_runs"] == 4

        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        assert stub.summary_calls == 3
        assert stub.embed_calls == 2
        assert _json_dict(authed.get(STATE))["status"] == "ready"

    def test_unexpected_refresh_exception_sets_error_and_preserves_prior_result(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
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
        assert _json_dict(authed.get(STATE))["status"] == "ready"

        def exploding_embed(
            base_url: str, api_key: str, model: str, texts: list[str]
        ) -> list[list[float]]:
            _ = (base_url, api_key, model, texts)
            raise RuntimeError("embedding gateway exploded")

        monkeypatch.setattr(fg, "_embed", exploding_embed)
        assert authed.put(SETTINGS, json={"embedding_model": "broken-embed"}).status_code == 200
        assert authed.post(REFRESH, json={"last": 10}).status_code == 202

        errored = _json_dict(authed.get(STATE))
        assert errored["status"] == "error"
        assert "embedding gateway exploded" in str(errored["error"])
        prior_result = _as_dict(errored["result"])
        assert len(_as_list(prior_result["groups"])) == 1

        monkeypatch.setattr(fg, "_embed", stub.embed)
        assert authed.put(SETTINGS, json={"embedding_model": "alt-embed"}).status_code == 200
        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        assert _json_dict(authed.get(STATE))["status"] == "ready"

    def test_conflict_when_refresh_already_running(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        authed = make_authed_client("u1", session)
        _enable(authed)
        session.add(FailureGroupingStateDB(project="p1", status="running"))
        session.commit()
        assert authed.post(REFRESH).status_code == 409

    def test_recover_interrupted_refreshes_frees_the_conflict_guard(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        authed = make_authed_client("u1", session)
        _enable(authed)
        session.add(FailureGroupingStateDB(project="p1", status="running"))
        session.commit()

        assert fg.recover_interrupted_refreshes(session) == 1
        state = _json_dict(authed.get(STATE))
        assert state["status"] == "error"
        assert "restart" in str(state["error"])
        assert fg.recover_interrupted_refreshes(session) == 0

    def test_contrast_examples_never_include_cluster_own_members(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
    ) -> None:
        """When union-find merges root 0 under root 1 (v0-v2 then v1-v2),
        members[0] is 0 while the cluster label is 1; contrast filtering must
        compare against the cluster label, not members[0]."""
        _seed(session)
        ts = NOW - timedelta(hours=2)
        _seed_failed_run(
            session,
            "r-0",
            completed_at=ts,
            failed_checks=[{"name": "c0", "reasoning": "alpha"}],
        )
        _seed_failed_run(
            session,
            "r-1",
            completed_at=ts - timedelta(seconds=1),
            failed_checks=[{"name": "c1", "reasoning": "beta"}],
        )
        _seed_failed_run(
            session,
            "r-2",
            completed_at=ts - timedelta(seconds=2),
            failed_checks=[{"name": "c2", "reasoning": "bridge"}],
        )

        naming_payloads: list[dict[str, object]] = []

        def chat(
            base_url: str, api_key: str, model: str, system: str, user: str
        ) -> str:
            _ = (base_url, api_key, model)
            if "name clusters" in system:
                naming_payloads.append(_as_dict(loads_json(user)))
                return '{"name": "Bridged cluster", "description": "shared failure"}'
            if "alpha" in user:
                return "alpha"
            if "beta" in user:
                return "beta"
            return "bridge"

        def embed(
            base_url: str, api_key: str, model: str, texts: list[str]
        ) -> list[list[float]]:
            _ = (base_url, api_key, model)
            mapping = {
                "alpha": [1.0, 0.0],
                "beta": [0.5, 0.866],
                "bridge": [0.866, 0.5],
            }
            return [mapping[t] for t in texts]

        monkeypatch.setattr(fg, "_chat", chat)
        monkeypatch.setattr(fg, "_embed", embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable(authed)

        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        assert len(naming_payloads) == 1
        assert naming_payloads[0]["contrasts"] == []

    def test_extracts_standard_genai_span_attributes_and_survives_malformed_report(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
    ) -> None:
        _seed(session)
        ts = NOW - timedelta(hours=2)
        _seed_failed_run(session, "r-genai", completed_at=ts, trace_run_id="trace-1")
        _ = session.connection().execute(
            text(
                "INSERT INTO agent_task_check_reports (run_id, value_json, created_at) "
                + "VALUES (:run_id, :value_json, :created_at)"
            ),
            {"run_id": "r-genai", "value_json": '{"malformed": true}', "created_at": ts},
        )
        session.add(
            OtlpSpanDB(
                project_id="p1",
                trace_id="trace-1",
                span_id="span-1",
                span_name="execute_tool",
                start_time=ts,
                attributes={
                    "gen_ai.tool.name": "sql_query",
                    "gen_ai.tool.call.arguments": '{"q":"SELECT 1"}',
                    "gen_ai.response.text": "could not locate table",
                },
            )
        )
        session.commit()

        stub = StubModels()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable(authed)

        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        assert len(stub.seen_inputs) == 1
        assert 'sql_query({"q":"SELECT 1"})' in stub.seen_inputs[0]
        assert "could not locate table" in stub.seen_inputs[0]

    def test_final_reply_is_the_agents_and_not_a_check_or_judge_verdict(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
    ) -> None:
        _seed(session)
        ts = NOW - timedelta(hours=2)
        _seed_failed_run(session, "r-graded", completed_at=ts, trace_run_id="trace-2")
        spans: list[tuple[str, dict[str, object]]] = [
            (
                "gen_ai.chat some-model",
                {
                    "gen_ai.operation.name": "chat",
                    "gen_ai.output.messages": json.dumps(
                        [{"role": "assistant", "parts": [{"type": "text", "content": "Here is the clause."}]}]
                    ),
                },
            ),
            (
                "sim-user",
                {
                    "apo.harness": True,
                    "gen_ai.operation.name": "chat",
                    "gen_ai.output.messages": json.dumps([{"role": "assistant", "content": "Still wrong."}]),
                },
            ),
            ("checks.run", {"gen_ai.response.text": "0/1 checks passed"}),
            ("check:the ticket describes the problem", {"gen_ai.response.text": "The value to evaluate is empty."}),
            ("judge:the ticket describes the problem", {"gen_ai.response.text": "No value was provided to evaluate."}),
        ]
        for index, (span_name, attributes) in enumerate(spans):
            session.add(
                OtlpSpanDB(
                    project_id="p1",
                    trace_id="trace-2",
                    span_id=f"span-{index}",
                    span_name=span_name,
                    start_time=ts + timedelta(seconds=index),
                    attributes=attributes,
                )
            )
        session.commit()

        stub = StubModels()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable(authed)

        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        assert len(stub.seen_inputs) == 1
        assert "final reply: Here is the clause." in stub.seen_inputs[0]
        assert "Still wrong." not in stub.seen_inputs[0]
        assert "evaluate" not in stub.seen_inputs[0]


class TestAutoIngest:
    def test_skips_old_runs_and_assigns_new_matching_run_without_renaming(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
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
        assert stub.naming_calls == 1

        _seed_failed_run(
            session,
            "r-old",
            completed_at=NOW - timedelta(days=2),
            failed_checks=[{"name": "final-answer", "reasoning": "no final answer submitted"}],
        )
        assert fg.ingest_failed_run(session, "p1", "r-old", chat=stub.chat, embed=stub.embed) is None

        _seed_failed_run(
            session,
            "r-new-match",
            completed_at=datetime.now(timezone.utc) + timedelta(seconds=5),
            failed_checks=[{"name": "final-answer", "reasoning": "no final answer submitted"}],
        )
        state = fg.ingest_failed_run(
            session, "p1", "r-new-match", chat=stub.chat, embed=stub.embed
        )
        assert state is not None
        assert stub.naming_calls == 1

        calls_before = stub.summary_calls
        _ = fg.ingest_failed_run(
            session, "p1", "r-new-match", chat=stub.chat, embed=stub.embed
        )
        assert stub.summary_calls == calls_before

        payload = _json_dict(authed.get(STATE))
        result = _as_dict(payload["result"])
        first_group = _as_dict(_as_list(result["groups"])[0])
        member_ids = [_as_dict(run)["run_id"] for run in _as_list(first_group["runs"])]
        assert set(member_ids) == {"r-a1", "r-a2", "r-new-match"}
        assert len(member_ids) == 3

    def test_unmatched_new_runs_recluster_at_threshold_without_thrashing(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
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

        _ = fg.ingest_failed_run(
            session, "p1", "r-u1", chat=stub.chat, embed=stub.embed, recluster_threshold=2
        )
        mid = _json_dict(authed.get(STATE))
        mid_result = _as_dict(mid["result"])
        assert mid_result["groups"] == []
        assert mid_result["outliers"] == ["r-u1"]
        assert len(_as_list(mid_result["outlier_runs"])) == 1
        assert stub.naming_calls == 0

        _ = fg.ingest_failed_run(
            session, "p1", "r-u2", chat=stub.chat, embed=stub.embed, recluster_threshold=2
        )
        final = _json_dict(authed.get(STATE))
        final_result = _as_dict(final["result"])
        final_groups = _as_list(final_result["groups"])
        assert len(final_groups) == 1
        first_group = _as_dict(final_groups[0])
        assert first_group["name"] == "Never answers"
        assert {_as_dict(r)["run_id"] for r in _as_list(first_group["runs"])} == {
            "r-u1",
            "r-u2",
        }
        assert stub.naming_calls == 1

        # Unique outliers that do not form a new cluster reset the counter so
        # subsequent unmatched failures do not re-name existing clusters every run.
        _seed_failed_run(
            session,
            "r-o1",
            completed_at=future + timedelta(seconds=2),
            failed_checks=[{"name": "totals", "reasoning": "totals miscalculated"}],
        )
        _seed_failed_run(
            session,
            "r-o2",
            completed_at=future + timedelta(seconds=3),
            failed_checks=[{"name": "fields", "reasoning": "required fields omitted"}],
        )
        _ = fg.ingest_failed_run(
            session, "p1", "r-o1", chat=stub.chat, embed=stub.embed, recluster_threshold=2
        )
        assert stub.naming_calls == 1
        _ = fg.ingest_failed_run(
            session, "p1", "r-o2", chat=stub.chat, embed=stub.embed, recluster_threshold=2
        )
        assert stub.naming_calls == 2

        _seed_failed_run(
            session,
            "r-o3",
            completed_at=future + timedelta(seconds=4),
            failed_checks=[{"name": "other", "reasoning": "something else"}],
        )
        _ = fg.ingest_failed_run(
            session, "p1", "r-o3", chat=stub.chat, embed=stub.embed, recluster_threshold=2
        )
        assert stub.naming_calls == 2

    def test_unmatched_runs_stay_newest_first(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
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
        for run_id in ("r-u1", "r-u2"):
            _ = fg.ingest_failed_run(
                session, "p1", run_id, chat=stub.chat, embed=stub.embed, recluster_threshold=99
            )
        result = _as_dict(_json_dict(authed.get(STATE))["result"])
        assert result["outliers"] == ["r-u2", "r-u1"]
        outlier_ids = [_as_dict(run)["run_id"] for run in _as_list(result["outlier_runs"])]
        assert outlier_ids == ["r-u2", "r-u1"]


class TestProjectDeletionCleanup:
    def test_reset_clears_state_and_delete_clears_settings_and_key(
        self, session: Session
    ) -> None:
        _seed(session)
        _ = fg.update_settings(session, "p1", api_key="sk-secret", enabled=True)
        session.add(
            FailureGroupingStateDB(
                project="p1",
                status="ready",
                groups_json={"groups": [], "outliers": ["r-1"]},
            )
        )
        session.commit()

        reset_counts = delete_project_data(
            session, "p1", keep_project=True, keep_api_keys=True
        )
        assert reset_counts.get("failure_grouping_state") == 1
        assert session.get(FailureGroupingStateDB, "p1") is None
        assert session.get(FailureGroupingSettingsDB, "p1") is not None

        session.add(FailureGroupingStateDB(project="p1", status="ready"))
        session.commit()

        delete_counts = delete_project_data(
            session, "p1", keep_project=False, keep_api_keys=False
        )
        assert delete_counts.get("failure_grouping_state") == 1
        assert delete_counts.get("failure_grouping_settings") == 1
        assert session.get(FailureGroupingStateDB, "p1") is None
        assert session.get(FailureGroupingSettingsDB, "p1") is None


@final
class ChatOnlyStub:
    """A chat-only provider: grouping and matching go through chat, embedding fails."""

    def __init__(self) -> None:
        self.summaries = StubModels()
        self.grouping_calls = 0
        self.assign_calls = 0

    @property
    def summary_calls(self) -> int:
        return self.summaries.summary_calls

    @property
    def naming_calls(self) -> int:
        return self.summaries.naming_calls

    def chat(
        self, base_url: str, api_key: str, model: str, system: str, user: str
    ) -> str:
        if system == fg.GROUPING_SYSTEM:
            self.grouping_calls += 1
            same = [
                _as_dict(item)["n"]
                for item in _as_list(loads_json(user))
                if "never submitted" in str(_as_dict(item)["summary"])
            ]
            return json.dumps(
                {
                    "groups": [
                        {
                            "name": "Never answers",
                            "description": "computed but never submitted",
                            "runs": [*same, same[0], 99],
                        },
                        {"name": "Lonely", "description": "one run", "runs": [1]},
                    ]
                }
            )
        if system == fg.ASSIGN_SYSTEM:
            self.assign_calls += 1
            matched = "never submitted" in str(_as_dict(loads_json(user))["run"])
            return '{"group": 1}' if matched else '{"group": null}'
        return self.summaries.chat(base_url, api_key, model, system, user)

    def embed(
        self, base_url: str, api_key: str, model: str, texts: list[str]
    ) -> list[list[float]]:
        _ = (base_url, api_key, model, texts)
        raise AssertionError("chat-only grouping must not call the embedding endpoint")


def _enable_chat_only(client: TestClient) -> None:
    response = client.put(
        SETTINGS,
        json={
            "api_key": "sk-test",
            "enabled": True,
            "base_url": "http://stub/",
            "embedding_model": "",
        },
    )
    assert response.status_code == 200, response.text
    assert _json_dict(response)["embedding_model"] == ""


class TestChatOnlyGrouping:
    def test_refresh_groups_and_names_in_one_call_without_embeddings(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
    ) -> None:
        _seed(session)
        _seed_runs(session, completed_at=NOW - timedelta(hours=2))
        stub = ChatOnlyStub()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable_chat_only(authed)

        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        result = _as_dict(_json_dict(authed.get(STATE))["result"])
        groups = _as_list(result["groups"])
        assert [_as_dict(group)["name"] for group in groups] == ["Never answers"]
        assert {_as_dict(run)["run_id"] for run in _as_list(_as_dict(groups[0])["runs"])} == {
            "r-a1",
            "r-a2",
        }
        assert set(_as_list(result["outliers"])) == {"r-b1", "r-b2"}
        assert result["embedding_model"] == ""
        assert result["threshold"] is None
        assert (stub.grouping_calls, stub.naming_calls, stub.summary_calls) == (1, 0, 3)

        preview = _json_dict(authed.post(PREVIEW, json={"last": 10}))
        assert (preview["cached_runs"], preview["uncached_runs"]) == (4, 0)

    def test_new_run_is_matched_by_name_in_one_call(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
    ) -> None:
        _seed(session)
        _seed_runs(session, completed_at=NOW - timedelta(hours=2))
        stub = ChatOnlyStub()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable_chat_only(authed)
        assert authed.post(REFRESH, json={"last": 10}).status_code == 202

        later = datetime.now(timezone.utc) + timedelta(seconds=5)
        _seed_failed_run(
            session,
            "r-match",
            completed_at=later,
            failed_checks=[{"name": "final-answer", "reasoning": "no final answer submitted"}],
        )
        _seed_failed_run(
            session,
            "r-new",
            completed_at=later,
            failed_checks=[{"name": "totals", "reasoning": "totals miscalculated"}],
        )
        _ = fg.ingest_failed_run(session, "p1", "r-match", chat=stub.chat, embed=stub.embed)
        _ = fg.ingest_failed_run(session, "p1", "r-new", chat=stub.chat, embed=stub.embed)

        result = _as_dict(_json_dict(authed.get(STATE))["result"])
        groups = _as_list(result["groups"])
        runs = _as_list(_as_dict(groups[0])["runs"])
        assert {_as_dict(run)["run_id"] for run in runs} == {"r-a1", "r-a2", "r-match"}
        assert "r-new" in _as_list(result["outliers"])
        assert (stub.assign_calls, stub.grouping_calls) == (2, 1)


RESOLUTIONS = "/v1/projects/p1/failure-grouping/resolutions"


def _group_names(state: dict[str, object]) -> list[str]:
    result = _as_dict(state["result"])
    return [str(_as_dict(group)["name"]) for group in _as_list(result["groups"])]


class TestResolveAndWindow:
    def test_resolving_a_group_hides_its_runs_until_it_fails_again(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
    ) -> None:
        _seed(session)
        _seed_runs(session, completed_at=NOW - timedelta(hours=2))
        stub = ChatOnlyStub()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable_chat_only(authed)
        assert authed.post(REFRESH, json={"last": 10}).status_code == 202

        resolved = authed.post(RESOLUTIONS, json={"group_name": "Never answers"})
        assert resolved.status_code == 200, resolved.text
        body = _json_dict(resolved)
        assert _group_names(body) == []
        resolution = _as_dict(_as_list(body["resolutions"])[0])
        assert (resolution["name"], resolution["run_count"]) == ("Never answers", 2)
        assert authed.post(RESOLUTIONS, json={"group_name": "Never answers"}).status_code == 404
        assert authed.post(RESOLUTIONS, json={"group_name": "Nope"}).status_code == 404

        _seed_failed_run(
            session,
            "r-again",
            completed_at=datetime.now(timezone.utc) + timedelta(seconds=5),
            failed_checks=[{"name": "final-answer", "reasoning": "no final answer submitted"}],
        )
        _ = fg.ingest_failed_run(session, "p1", "r-again", chat=stub.chat, embed=stub.embed)
        group = _as_dict(_as_list(_as_dict(_json_dict(authed.get(STATE))["result"])["groups"])[0])
        assert [_as_dict(run)["run_id"] for run in _as_list(group["runs"])] == ["r-again"]
        assert group["resolved_at"] == resolution["resolved_at"]

        reopened = authed.delete(f"{RESOLUTIONS}/{resolution['id']}")
        assert reopened.status_code == 200, reopened.text
        runs = _as_list(_as_dict(_as_list(_as_dict(_json_dict(reopened)["result"])["groups"])[0])["runs"])
        assert {_as_dict(run)["run_id"] for run in runs} == {"r-a1", "r-a2", "r-again"}
        assert _json_dict(reopened)["resolutions"] == []
        assert authed.delete(f"{RESOLUTIONS}/{resolution['id']}").status_code == 404

    def test_runs_older_than_the_window_leave_the_map_and_the_grouping(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
    ) -> None:
        _seed(session)
        _seed_runs(session, completed_at=NOW - timedelta(days=10))
        stub = ChatOnlyStub()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable_chat_only(authed)
        assert _json_dict(authed.get(SETTINGS))["window_days"] == 30
        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        assert _group_names(_json_dict(authed.get(STATE))) == ["Never answers"]

        saved = authed.put(SETTINGS, json={"window_days": 7})
        assert _json_dict(saved)["window_days"] == 7
        state = _json_dict(authed.get(STATE))
        assert _group_names(state) == []
        assert _as_list(_as_dict(state["result"])["outliers"]) == []
        preview = _json_dict(authed.post(PREVIEW, json={"last": 10}))
        assert preview["matched_runs"] == 0
        assert "within the last 7 days" in str(preview["scope"])

        assert _json_dict(authed.put(SETTINGS, json={"window_days": 0}))["window_days"] is None
        assert _group_names(_json_dict(authed.get(STATE))) == ["Never answers"]

    def test_ingest_drops_runs_older_than_the_window_from_storage(
        self,
        monkeypatch: MonkeyPatchLike,
        make_authed_client: MakeAuthedClient,
        session: Session,
    ) -> None:
        _seed(session)
        _seed_runs(session, completed_at=NOW - timedelta(days=10))
        stub = ChatOnlyStub()
        monkeypatch.setattr(fg, "_chat", stub.chat)
        monkeypatch.setattr(fg, "_embed", stub.embed)
        _point_background_task_at_test_db(monkeypatch)
        authed = make_authed_client("u1", session)
        _enable_chat_only(authed)
        assert authed.post(REFRESH, json={"last": 10}).status_code == 202
        assert authed.put(SETTINGS, json={"window_days": 7}).status_code == 200

        _seed_failed_run(
            session,
            "r-new",
            completed_at=datetime.now(timezone.utc) + timedelta(seconds=5),
            failed_checks=[{"name": "totals", "reasoning": "totals miscalculated"}],
        )
        _ = fg.ingest_failed_run(session, "p1", "r-new", chat=stub.chat, embed=stub.embed)
        state = session.get(FailureGroupingStateDB, "p1")
        assert state is not None
        session.refresh(state)
        stored = state.groups_json
        assert _as_list(stored["groups"]) == []
        assert _as_list(stored["outliers"]) == ["r-new"]


class TestResolveEdgeCases:
    def _state(
        self, session: Session, groups: list[dict[str, object]], outliers: list[str] | None = None
    ) -> None:
        unmatched = outliers or []
        state = FailureGroupingStateDB(
            project="p1",
            status="ready",
            groups_json={
                "groups": list[object](groups),
                "outliers": list[object](unmatched),
                "outlier_runs": [self._run(run_id, 1) for run_id in unmatched],
            },
        )
        session.add(state)
        session.commit()

    def _run(self, run_id: str, hours_ago: float) -> dict[str, object]:
        at = (datetime.now(timezone.utc) - timedelta(hours=hours_ago)).isoformat()
        return {"run_id": run_id, "task_id": "t", "summary": "s", "status": "failed", "completed_at": at}

    def test_resolve_picks_the_shown_group_when_names_repeat(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        self._state(
            session,
            [
                {"name": "X", "description": "first", "runs": [self._run("a", 3)]},
                {"name": "X", "description": "second", "runs": [self._run("c", 2)]},
            ],
        )
        authed = make_authed_client("u1", session)
        body = _json_dict(authed.post(RESOLUTIONS, json={"group_name": "X", "run_ids": ["c"]}))
        groups = [_as_dict(group) for group in _as_list(_as_dict(body["result"])["groups"])]
        assert [[_as_dict(run)["run_id"] for run in _as_list(g["runs"])] for g in groups] == [["a"]]
        assert groups[0].get("resolved_at") is None
        assert _as_dict(_as_list(body["resolutions"])[0])["description"] == "second"

        state = session.get(FailureGroupingStateDB, "p1")
        assert state is not None
        session.refresh(state)
        state.groups_json = {
            "groups": [
                {"name": "X", "description": "first", "runs": [self._run("a", 3), self._run("n", -0.01)]},
                {"name": "X", "description": "second", "runs": [self._run("c", 2)]},
            ],
            "outliers": [],
            "outlier_runs": [],
        }
        session.add(state)
        session.commit()
        shown = _as_list(_as_dict(_json_dict(authed.get(STATE))["result"])["groups"])
        assert [_as_dict(group).get("resolved_at") for group in shown] == [None]

    def test_failed_again_is_measured_against_the_resolution_before_the_run(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        self._state(session, [{"name": "X", "description": "d", "runs": [self._run("a", 5)]}])
        authed = make_authed_client("u1", session)
        first = _json_dict(authed.post(RESOLUTIONS, json={"group_name": "X"}))
        first_id = _as_dict(_as_list(first["resolutions"])[0])["id"]
        state = session.get(FailureGroupingStateDB, "p1")
        assert state is not None
        session.refresh(state)
        later = self._run("c", -0.01)
        state.groups_json = {
            "groups": [{"name": "X", "description": "d", "runs": [self._run("a", 5), later]}],
            "outliers": [],
            "outlier_runs": [],
        }
        session.add(state)
        session.commit()
        assert authed.post(RESOLUTIONS, json={"group_name": "X"}).status_code == 200
        reopened = _json_dict(authed.delete(f"{RESOLUTIONS}/{first_id}"))
        group = _as_dict(_as_list(_as_dict(reopened["result"])["groups"])[0])
        assert [_as_dict(run)["run_id"] for run in _as_list(group["runs"])] == ["a"]
        assert group.get("resolved_at") is None

    def test_resolutions_older_than_the_window_are_dropped(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        self._state(session, [{"name": "X", "description": "d", "runs": [self._run("a", 1)]}])
        state = session.get(FailureGroupingStateDB, "p1")
        assert state is not None
        old = (datetime.now(timezone.utc) - timedelta(days=40)).isoformat()
        state.resolutions_json = [
            {"id": "res_old", "name": "Old", "description": "", "run_ids": ["z"], "resolved_at": old}
        ]
        session.add(state)
        session.commit()
        authed = make_authed_client("u1", session)
        assert _json_dict(authed.get(STATE))["resolutions"] == []
        # Hidden, not deleted: a later resolve keeps it, so widening the window keeps "z" resolved.
        assert authed.post(RESOLUTIONS, json={"group_name": "X"}).status_code == 200
        session.refresh(state)
        assert [_as_dict(item)["id"] for item in state.resolutions_json][0] == "res_old"

    def test_resolve_single_runs_by_id_without_a_group_name(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        self._state(
            session,
            [{"name": "X", "description": "d", "runs": [self._run("a", 3), self._run("c", 2)]}],
            outliers=["z"],
        )
        authed = make_authed_client("u1", session)

        body = _json_dict(authed.post(RESOLUTIONS, json={"run_ids": ["c"]}))
        result = _as_dict(body["result"])
        groups = _as_list(result["groups"])
        assert [_as_dict(run)["run_id"] for run in _as_list(_as_dict(groups[0])["runs"])] == ["a"]
        assert _as_list(result["outliers"]) == ["z"]
        resolution = _as_dict(_as_list(body["resolutions"])[0])
        assert (resolution["name"], resolution["run_count"]) == ("X", 1)

        body = _json_dict(authed.post(RESOLUTIONS, json={"run_ids": ["z"]}))
        result = _as_dict(body["result"])
        assert _as_list(result["outliers"]) == []
        assert _as_list(result["outlier_runs"]) == []
        assert _as_dict(_as_list(body["resolutions"])[0])["name"] == "Unmatched runs"

    def test_resolve_by_id_from_several_places_reads_as_selected_runs(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        self._state(
            session, [{"name": "X", "description": "d", "runs": [self._run("a", 3)]}], outliers=["z"]
        )
        authed = make_authed_client("u1", session)
        body = _json_dict(authed.post(RESOLUTIONS, json={"run_ids": ["a", "z", "not-there"]}))
        resolution = _as_dict(_as_list(body["resolutions"])[0])
        assert (resolution["name"], resolution["run_count"]) == ("Selected runs", 2)
        assert _as_dict(body["result"])["groups"] == []

    def test_resolve_needs_a_name_or_ids_and_open_runs(
        self, make_authed_client: MakeAuthedClient, session: Session
    ) -> None:
        _seed(session)
        self._state(session, [{"name": "X", "description": "d", "runs": [self._run("a", 3)]}])
        authed = make_authed_client("u1", session)
        assert authed.post(RESOLUTIONS, json={}).status_code == 422
        assert authed.post(RESOLUTIONS, json={"group_name": ""}).status_code == 422
        unknown = authed.post(RESOLUTIONS, json={"run_ids": ["nope"]})
        assert unknown.status_code == 404
        assert "none of the given runs are open" in unknown.text


def test_window_bounds_an_explicit_backfill_and_ingest(
    monkeypatch: MonkeyPatchLike, make_authed_client: MakeAuthedClient, session: Session
) -> None:
    _seed(session)
    _seed_runs(session, completed_at=NOW - timedelta(days=10))
    stub = ChatOnlyStub()
    monkeypatch.setattr(fg, "_chat", stub.chat)
    monkeypatch.setattr(fg, "_embed", stub.embed)
    authed = make_authed_client("u1", session)
    _enable_chat_only(authed)
    assert authed.put(SETTINGS, json={"window_days": 7}).status_code == 200
    preview = _json_dict(authed.post(PREVIEW, json={"since": (NOW - timedelta(days=20)).isoformat()}))
    assert preview["matched_runs"] == 0
    settings = session.get(FailureGroupingSettingsDB, "p1")
    assert settings is not None
    settings.enabled_at = NOW - timedelta(days=30)
    session.add(settings)
    session.commit()
    assert fg.ingest_failed_run(session, "p1", "r-a1", chat=stub.chat, embed=stub.embed) is None
    assert stub.summary_calls == 0
