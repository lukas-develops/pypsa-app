"""The study without bundle and reviewer: scope hands over to `study_change`."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest

from contextgraph import Interactive
from pypsa_app.backend.graph._study import bundle_ready, change_ready
from pypsa_app.backend.services.assistant.graph import chat_graph, is_study_node
from pypsa_app.backend.services.study.facts import study_facts
from tests.support.agent_monitors import add_session
from tests.support.users import add_project, add_user

if TYPE_CHECKING:
    from sqlalchemy.orm import Session

TOOLS = (
    "study_specs",
    "knowledge",
    "policy",
    "documents",
    "charts",
    "networks",
    "exec",
    "runs",
    "backends",
    "stage",
    "feedback",
)


@pytest.fixture
def settings_overrides(request: pytest.FixtureRequest) -> dict[str, object]:
    """The instance default (controls off), or controls on for a marked test."""
    return {"agent": {"study_controls": getattr(request, "param", False)}}


def test_the_change_stage_is_a_study_node_that_only_leaves_to_chat() -> None:
    graph = chat_graph()
    node = graph.node("study_change")

    assert isinstance(node, Interactive)
    assert node.tools == TOOLS
    assert not {"study_bundle", "study_close"} & set(node.tools)
    assert is_study_node("study_change")
    assert [edge.target for edge in graph.next_edges("study_change")] == ["chat"]
    assert {spawn.target for spawn in node.spawn} == {"diagnosis", "watch"}


def test_scope_leads_to_the_change_stage_or_the_bundle_stage_by_condition() -> None:
    edges = {edge.target: edge.when for edge in chat_graph().next_edges("study_scope")}

    assert edges == {
        "study_change": change_ready,
        "study_bundle": bundle_ready,
        "chat": None,
    }


@pytest.mark.parametrize(
    ("facts", "change", "bundle"),
    [
        ({"specs_ready": False, "study_controls": False}, False, False),
        ({"specs_ready": False, "study_controls": True}, False, False),
        ({"specs_ready": True, "study_controls": False}, True, False),
        ({"specs_ready": True, "study_controls": True}, False, True),
    ],
)
def test_exactly_one_stage_opens_once_the_specs_pass(
    facts: dict[str, Any], *, change: bool, bundle: bool
) -> None:
    view: Any = None

    assert change_ready(view, facts) is change
    assert bundle_ready(view, facts) is bundle


def test_the_instance_default_runs_a_study_without_the_controls(db: Session) -> None:
    user = add_user(db)
    session = add_session(db, user, add_project(db, user))

    assert study_facts(db)(str(session.id), "study_controls") is False


@pytest.mark.parametrize("settings_overrides", [True], indirect=True)
def test_the_setting_brings_the_controls_back(db: Session) -> None:
    user = add_user(db)
    session = add_session(db, user, add_project(db, user))

    assert study_facts(db)(str(session.id), "study_controls") is True
