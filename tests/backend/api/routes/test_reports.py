"""Report CRUD and the rules that are easy to get wrong.

A report always lives in a project, and read/write access follows the caller's
role on it. VIEWER reads, EDITOR creates, saves, and deletes. The row is
the metadata, the markdown body and a concurrency token.
"""

import uuid

import pytest
from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import delete
from sqlalchemy.orm import Session

import pypsa_app.backend.services.reports.document as report_service
from pypsa_app.backend.api.routes.reports import router as reports_router
from pypsa_app.backend.errors import NotFoundError, UnprocessableError
from pypsa_app.backend.models import (
    Project,
    ProjectRole,
    Report,
    User,
)
from pypsa_app.backend.schemas.report import REPORT_TEXT_MAX
from tests.support.users import (
    add_member,
    add_project,
    add_user,
    admin_user,
    authenticate_as,
    editor_access,
)


@pytest.fixture
def routers() -> tuple[tuple[APIRouter, str], ...]:
    return ((reports_router, "/reports"),)


@pytest.fixture
def client(app: FastAPI) -> TestClient:
    return TestClient(app)


def caller(db: Session) -> User:
    """The admin the app fixture authenticates as."""
    return admin_user(db)


@pytest.fixture
def project(db: Session) -> Project:
    """A project owned by the caller the app fixture authenticates as."""
    return add_project(db, caller(db))


def create(client: TestClient, project: Project, **body) -> dict:
    res = client.post(
        "/reports/",
        json={"name": "Overview", "project_id": str(project.id), **body},
    )
    assert res.status_code == 201, res.text
    return res.json()


# ---------------------------------------------------------------------------
# Create
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("markdown", "stored"),
    [("# Overview\nSome prose.", "# Overview\nSome prose."), (None, "")],
    ids=["with-body", "without-body"],
)
def test_create_stores_the_body_on_the_row(
    client: TestClient,
    db: Session,
    project: Project,
    markdown: str | None,
    stored: str,
) -> None:
    body = {} if markdown is None else {"markdown": markdown}
    report = create(client, project, **body)

    assert report["markdown"] == stored
    assert report["project_id"] == str(project.id)
    assert report["effective_role"] == "owner"

    row = db.get(Report, uuid.UUID(report["id"]))
    assert row is not None
    assert row.markdown == stored


def test_a_create_needs_a_project_the_caller_may_edit(
    app: FastAPI, client: TestClient, db: Session
) -> None:
    project = add_project(db, add_user(db))
    stranger, viewer = add_user(db), add_user(db)
    add_member(db, project, viewer, ProjectRole.VIEWER)
    theirs = {"project_id": str(project.id)}

    for user, body, status, fragment in (
        (stranger, {}, 422, "project_id"),
        (stranger, {"project_id": str(uuid.uuid4())}, 404, "Project not found"),
        (stranger, theirs, 404, "Project not found"),
        (viewer, theirs, 403, "editor role"),
    ):
        authenticate_as(app, user)
        res = client.post("/reports/", json={"name": "Nope", **body})

        assert res.status_code == status, res.text
        assert fragment in res.text


# ---------------------------------------------------------------------------
# Read
# ---------------------------------------------------------------------------


def test_the_unscoped_list_shows_every_readable_report(
    app: FastAPI, client: TestClient, db: Session
) -> None:
    owner = add_user(db)
    authenticate_as(app, owner)
    open_project = add_project(db, owner, instance_visible=True)
    public = create(client, open_project, markdown="# Body")
    create(client, add_project(db, owner))

    authenticate_as(app, add_user(db))
    res = client.get("/reports/")

    assert res.status_code == 200
    items = res.json()
    assert {r["id"] for r in items} == {public["id"]}
    assert all("markdown" not in item for item in items)


def test_a_stranger_cannot_read_a_report_in_a_private_project(
    app: FastAPI, client: TestClient, db: Session
) -> None:
    owner = add_user(db)
    authenticate_as(app, owner)
    project = add_project(db, owner)
    report = create(client, project)
    assert client.get(f"/reports/{report['id']}").status_code == 200

    authenticate_as(app, add_user(db))
    assert client.get(f"/reports/{report['id']}").status_code == 404
    assert report["id"] not in {r["id"] for r in client.get("/reports/").json()}


@pytest.mark.parametrize("caller_role", ["viewer", "stranger"])
def test_a_reader_who_is_no_editor_cannot_write(
    app: FastAPI, client: TestClient, db: Session, caller_role: str
) -> None:
    """A stranger reads through the project's instance visibility."""
    owner = add_user(db)
    project = add_project(db, owner, instance_visible=caller_role == "stranger")
    authenticate_as(app, owner)
    report = create(client, project, markdown="body")
    reader = add_user(db)
    if caller_role == "viewer":
        add_member(db, project, reader, ProjectRole.VIEWER)
    authenticate_as(app, reader)
    url = f"/reports/{report['id']}"
    assert client.get(url).status_code == 200

    for res in (
        client.put(url, json={"name": "Mine", "updated_at": report["updated_at"]}),
        client.delete(url),
        client.post(f"{url}/append", json={"markdown": "x"}),
    ):
        assert res.status_code == 403, res.text
        assert "editor role" in res.text
    row = db.get(Report, uuid.UUID(report["id"]))
    assert row is not None
    assert (row.name, row.markdown) == ("Overview", "body")


def test_an_unknown_report_is_404(client: TestClient) -> None:
    assert client.get(f"/reports/{uuid.uuid4()}").status_code == 404


# ---------------------------------------------------------------------------
# Write
# ---------------------------------------------------------------------------


def test_a_save_wins_with_the_current_token_naive_or_with_a_zone(
    client: TestClient, db: Session, project: Project
) -> None:
    """The token is a naive UTC time, a client may echo it back with a zone."""
    for zone in ("", "+00:00"):
        report = create(client, project, markdown="old")

        res = client.put(
            f"/reports/{report['id']}",
            json={
                "updated_at": f"{report['updated_at']}{zone}",
                "name": "Renamed",
                "markdown": "new body",
            },
        )

        assert res.status_code == 200, (zone, res.text)
        saved = res.json()
        assert saved["name"] == "Renamed"
        assert saved["markdown"] == "new body"
        assert saved["updated_at"] != report["updated_at"]
        row = db.get(Report, uuid.UUID(report["id"]))
        assert row is not None
        assert row.markdown == "new body"


def _row(db: Session, project: Project) -> Report:
    created = report_service.create_report(db, editor_access(project), "R", "")
    row = report_service.load_report(db, created.id)
    assert row is not None
    return row


def test_a_write_to_a_report_deleted_under_it_is_not_found(
    db: Session, project: Project
) -> None:
    report = _row(db, project)
    access = editor_access(project)
    token = report.updated_at
    db.execute(delete(Report).where(Report.id == report.id))
    db.commit()

    with pytest.raises(NotFoundError):
        report_service.save_report(
            db, access, report, expected=token, name="X", markdown=None
        )
    with pytest.raises(NotFoundError):
        report_service.edit_report(db, access, report, "", "text")


def test_a_save_on_a_stale_token_is_refused_and_hands_back_the_current_report(
    client: TestClient, db: Session, project: Project
) -> None:
    report = create(client, project, markdown="v0")
    stale = report["updated_at"]

    first = client.put(
        f"/reports/{report['id']}",
        json={"updated_at": stale, "name": "First", "markdown": "v1"},
    )
    assert first.status_code == 200

    second = client.put(
        f"/reports/{report['id']}", json={"updated_at": stale, "name": "Second"}
    )

    assert second.status_code == 409
    current = second.json()["report"]
    assert current["name"] == "First"
    assert current["markdown"] == "v1"
    assert current["updated_at"] == first.json()["updated_at"]
    assert second.json()["code"] == "report_conflict"


def test_save_and_edit_past_the_text_limit_are_unprocessable(
    db: Session, project: Project
) -> None:
    report = _row(db, project)
    access = editor_access(project)
    long = "x" * (REPORT_TEXT_MAX + 1)

    with pytest.raises(UnprocessableError, match="markdown must be 0 to 200000"):
        report_service.save_report(
            db, access, report, expected=report.updated_at, name=None, markdown=long
        )
    with pytest.raises(UnprocessableError, match="new_string"):
        report_service.edit_report(db, access, report, "", long)
    with pytest.raises(UnprocessableError, match="old_string"):
        report_service.edit_report(db, access, report, long, "x")


def test_an_edit_growing_the_body_past_the_text_limit_writes_nothing(
    db: Session, project: Project
) -> None:
    access = editor_access(project)
    body = "Q" + "x" * (REPORT_TEXT_MAX - 10)
    created = report_service.create_report(db, access, "R", body)
    report = report_service.load_report(db, created.id)
    assert report is not None
    before = report.updated_at

    with pytest.raises(UnprocessableError, match="markdown must be 0 to"):
        report_service.edit_report(db, access, report, "Q", "y" * 1000)

    db.expire_all()
    row = db.get(Report, created.id)
    assert row is not None
    assert row.markdown == body
    assert row.updated_at == before


def test_two_saves_in_the_same_second_get_distinct_tokens(
    client: TestClient, db: Session, project: Project
) -> None:
    """Sub-second fidelity is what makes updated_at usable as the token at all."""
    report = create(client, project)

    first = client.put(
        f"/reports/{report['id']}",
        json={"updated_at": report["updated_at"], "name": "A"},
    ).json()
    second = client.put(
        f"/reports/{report['id']}",
        json={"updated_at": first["updated_at"], "name": "B"},
    ).json()

    assert first["updated_at"] != report["updated_at"]
    assert second["updated_at"] != first["updated_at"]


def test_a_rename_changes_the_name_alone(
    client: TestClient, db: Session, project: Project
) -> None:
    """The body and the slug stay, and a sent project does not move the report."""
    report = create(client, project, name="Scenario notes", markdown="kept")
    other = add_project(db, caller(db))

    res = client.put(
        f"/reports/{report['id']}",
        json={
            "updated_at": report["updated_at"],
            "name": "Renamed",
            "project_id": str(other.id),
        },
    )

    assert res.status_code == 200, res.text
    kept = ("markdown", "slug", "project_id")
    assert {k: res.json()[k] for k in kept} == {k: report[k] for k in kept}
    assert (res.json()["name"], report["slug"]) == ("Renamed", "scenario-notes")


def test_a_save_cannot_move_a_report_between_projects(
    client: TestClient, db: Session, project: Project
) -> None:
    """project_id is absent from ReportUpdate, so a save cannot change it."""
    report = create(client, project)
    other = add_project(db, caller(db))

    res = client.put(
        f"/reports/{report['id']}",
        json={
            "updated_at": report["updated_at"],
            "name": "Renamed",
            "project_id": str(other.id),
        },
    )

    assert res.status_code == 200, res.text
    assert res.json()["project_id"] == str(project.id)


def test_the_report_list_filters_by_project(
    client: TestClient, db: Session, project: Project
) -> None:
    other = add_project(db, caller(db))
    create(client, project, name="Inside")
    create(client, other, name="Elsewhere")

    res = client.get(
        "/reports/",
        params={
            "filter_q": f'{{"type":"in","field":"project","values":["{project.id}"]}}'
        },
    )

    assert [(r["name"], r["slug"]) for r in res.json()] == [("Inside", "inside")]


def test_delete_leaves_no_report_row(
    client: TestClient, db: Session, project: Project
) -> None:
    report = create(client, project, markdown="bye")
    report_id = uuid.UUID(report["id"])

    assert client.delete(f"/reports/{report['id']}").status_code == 200

    assert client.get(f"/reports/{report['id']}").status_code == 404
    db.expire_all()
    assert db.get(Report, report_id) is None


# ---------------------------------------------------------------------------
# Append
# ---------------------------------------------------------------------------


def test_an_append_adds_a_block_the_report_lacks(
    client: TestClient, project: Project
) -> None:
    prose = "# Introduction\n\nResults follow."
    for body, text, appended, expected in (
        ("", "hello", True, "hello"),
        ("intro\n\n\n", "more", True, "intro\n\nmore"),
        (prose, "Intro", True, f"{prose}\n\nIntro"),
        ("::chart", "\n::chart  \n", False, "::chart"),
        ("a\n\n::chart\n\n\nb", "::chart", False, "a\n\n::chart\n\n\nb"),
    ):
        report = create(client, project, markdown=body)

        res = client.post(f"/reports/{report['id']}/append", json={"markdown": text})

        assert res.status_code == 200
        assert res.json()["appended"] is appended
        assert res.json()["report"]["markdown"] == expected
        moved = res.json()["report"]["updated_at"] != report["updated_at"]
        assert moved is appended


def test_an_append_past_the_text_limit_is_422_and_writes_nothing(
    client: TestClient, db: Session, project: Project
) -> None:
    report = create(client, project, markdown="x" * (REPORT_TEXT_MAX - 1))

    res = client.post(f"/reports/{report['id']}/append", json={"markdown": "yy"})

    assert res.status_code == 422
    db.expire_all()
    row = db.get(Report, uuid.UUID(report["id"]))
    assert row is not None
    assert row.markdown == "x" * (REPORT_TEXT_MAX - 1)
    assert row.updated_at.isoformat() == report["updated_at"].removesuffix("Z")


def test_a_save_with_the_pre_append_token_conflicts(
    client: TestClient, project: Project
) -> None:
    report = create(client, project, markdown="v0")
    appended = client.post(f"/reports/{report['id']}/append", json={"markdown": "v1"})
    assert appended.status_code == 200

    res = client.put(
        f"/reports/{report['id']}",
        json={"updated_at": report["updated_at"], "markdown": "mine"},
    )

    assert res.status_code == 409
    assert res.json()["report"]["markdown"] == "v0\n\nv1"


# ---------------------------------------------------------------------------
# Slug
# ---------------------------------------------------------------------------


def test_a_same_name_gets_a_numbered_slug_within_a_project_only(
    client: TestClient, db: Session, project: Project
) -> None:
    first = create(client, project, name="Scenario notes")
    second = create(client, project, name="Scenario notes")
    elsewhere = create(client, add_project(db, caller(db)), name="Scenario notes")

    assert first["slug"] == "scenario-notes"
    assert second["slug"] == "scenario-notes-2"
    assert elsewhere["slug"] == "scenario-notes"
    assert create(client, project, name="!!! ???")["slug"] == "report"


def test_a_blank_append_or_a_name_out_of_bounds_is_rejected(
    client: TestClient, project: Project
) -> None:
    report = create(client, project, name="Scenario notes", markdown="text")
    url = f"/reports/{report['id']}"

    for name in ("", "a" * 256):
        body = {"updated_at": report["updated_at"], "name": name}
        assert client.put(url, json=body).status_code == 422, name
    for markdown in ("", "  \n "):
        res = client.post(f"{url}/append", json={"markdown": markdown})
        assert res.status_code == 422, markdown

    assert client.get(url).json() == report


def test_resolve_report_finds_by_slug_and_lists_candidates_when_missing(
    client: TestClient, db: Session, project: Project
) -> None:
    created = create(client, project, name="Scenario notes")
    create(client, project, name="Other")
    access = editor_access(project)

    found = report_service.resolve_report(db, access, "scenario-notes")
    assert str(found.id) == created["id"]

    with pytest.raises(report_service.ReportNotFoundError) as exc:
        report_service.resolve_report(db, access, "nope")
    assert [c["slug"] for c in exc.value.extras()["candidates"]] == [
        "other",
        "scenario-notes",
    ]
    assert "scenario-notes" in str(exc.value)
    assert [r.slug for r in report_service.project_reports(db, access)] == [
        "other",
        "scenario-notes",
    ]


def _report_with(db: Session, project: Project, markdown: str) -> Report:
    created = report_service.create_report(db, editor_access(project), "R", markdown)
    report = report_service.load_report(db, created.id)
    assert report is not None
    return report


def _stored(db: Session, report: Report) -> str:
    db.expire_all()
    row = db.get(Report, report.id)
    assert row is not None
    return row.markdown


def test_an_edit_replaces_the_one_match_or_writes_nothing(
    db: Session, project: Project
) -> None:
    for markdown, old, expected in (
        ("alpha beta gamma", "beta", "alpha x gamma"),
        ("", "", "x"),
    ):
        report = _report_with(db, project, markdown)

        report_service.edit_report(db, editor_access(project), report, old, "x")

        assert _stored(db, report) == expected

    for markdown, old, error in (
        ("alpha beta", "missing", "not found"),
        ("a b a", "a", r"not unique .*\(2 matches\)"),
        ("abc", "", "not found"),
        ("|---|---|", "|---|", "not unique"),
    ):
        report = _report_with(db, project, markdown)

        with pytest.raises(UnprocessableError, match=error):
            report_service.edit_report(db, editor_access(project), report, old, "x")

        assert _stored(db, report) == markdown
