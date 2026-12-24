"""The boards service over a real record: read, place, remove, restore."""

from __future__ import annotations

import shutil
import uuid
from typing import TYPE_CHECKING

import pytest
from pydantic import TypeAdapter, ValidationError
from sqlalchemy import delete, select

from pypsa_app.backend.errors import NotFoundError, UnprocessableError
from pypsa_app.backend.models import BoardEntry, ProjectRole
from pypsa_app.backend.schemas.boards import (
    PlaceDefinition,
    PlaceEntry,
    PlaceItem,
)
from pypsa_app.backend.services import boards
from pypsa_app.backend.services.boards.merge import fingerprint
from pypsa_app.backend.services.charts.definition import parse_definition
from pypsa_app.backend.services.charts.recipes import recipes
from pypsa_app.backend.workdir.paths import project_dir
from tests.support.networks import add_example_project, stamp_example_record
from tests.support.users import admin_user, editor_access

if TYPE_CHECKING:
    from sqlalchemy.orm import Session

    from pypsa_app.backend.schemas.boards import Board, BoardFigure
    from pypsa_app.backend.schemas.charts import ChartDefinition
    from pypsa_app.backend.services.access.policy import Access
    from tests.support.networks import RecordedNetwork

NETWORK_RECIPES = recipes("network")


class Scope:
    """A solved record with an editor and a viewer on its project."""

    def __init__(self, db: Session) -> None:
        self.db = db
        self.record: RecordedNetwork = add_example_project(db, admin_user(db))
        assert self.record.project is not None
        self.editor: Access = editor_access(self.record.project)
        self.viewer: Access = editor_access(
            self.record.project, role=ProjectRole.VIEWER
        )
        self.path = self.record.path

    def board(self) -> Board:
        return boards.board(self.db, self.editor, "results", self.path)

    def figure(self, entry_id: str) -> BoardFigure:
        return next(f for f in self.board().figures if f.entry_id == entry_id)

    def place(self, *items: PlaceItem) -> list[boards.PlacedEntry]:
        return boards.place_charts(
            self.db, self.editor, "results", self.path, list(items), None
        )

    def remove(self, entry_id: str) -> Board:
        return boards.remove_entry(self.db, self.editor, "results", self.path, entry_id)

    def restore(self, entry_id: str) -> Board:
        return boards.restore_entry(
            self.db, self.editor, "results", self.path, entry_id
        )

    def new_row_for_test(self, definition: ChartDefinition) -> uuid.UUID:
        row = BoardEntry(
            project_id=self.editor.project.id,
            scope_kind="results",
            scope_id=self.path,
            position=0,
            slug="gone",
            origin="adjusted",
            definition=definition.model_dump(mode="json"),
            fingerprint=fingerprint(definition),
        )
        self.db.add(row)
        self.db.commit()
        return row.id

    def rows(self) -> list[BoardEntry]:
        self.db.expire_all()
        return list(self.db.scalars(select(BoardEntry).order_by(BoardEntry.position)))

    def clear(self) -> None:
        """Back to the catalogue. A fresh record costs seconds, so tests share one."""
        self.db.execute(delete(BoardEntry))
        self.db.commit()


# Two first-look slots of the network catalogue, shown on a board from the start:
# one the tests hide, restore and point at, one whose `fold` they adjust.
SHOWN = "cost-treemap"
FOLDED = "balance-horizon"


def hidden(board: Board) -> list[str]:
    return [h.slug for h in board.hidden]


def waiting(board: Board, *also: str) -> list[str]:
    """The slots under the hidden line: of the ones the board can draw, those it
    starts without, and `also`."""
    on = {f.slug for f in board.figures} | {h.slug for h in board.hidden}
    return [
        e.slug
        for e in NETWORK_RECIPES
        if e.slug in on and (not e.first_look or e.slug in also)
    ]


@pytest.fixture
def scope(db: Session) -> Scope:
    return Scope(db)


def test_slots_are_hidden_and_shown_again(scope: Scope) -> None:
    board = scope.restore("emissions")
    assert "emissions" in [f.entry_id for f in board.figures]
    [row] = scope.rows()
    assert (row.slug, row.definition) == ("emissions", None)

    board = scope.remove(SHOWN)
    assert SHOWN not in [f.entry_id for f in board.figures]
    assert SHOWN in hidden(board)
    assert {r.slug for r in scope.rows()} == {"emissions", SHOWN}

    scope.remove("emissions")
    board = scope.restore(SHOWN)
    assert hidden(board) == waiting(board)
    assert SHOWN in [f.entry_id for f in board.figures]
    assert scope.rows() == []

    with pytest.raises(NotFoundError):
        scope.restore(SHOWN)
    with pytest.raises(NotFoundError):
        scope.remove("nope")


def test_removing_an_appended_row_deletes_it(scope: Scope) -> None:
    [placed] = scope.place(PlaceDefinition(definition=variant(scope)))
    scope.remove(SHOWN)

    board = scope.remove(placed.entry_id)

    assert placed.entry_id not in [f.entry_id for f in board.figures]
    assert [r.slug for r in scope.rows()] == [SHOWN]


def test_removing_an_adjusted_slot_leaves_it_hidden(scope: Scope) -> None:
    scope.place(PlaceDefinition(definition=variant(scope), replace=FOLDED))

    board = scope.remove(FOLDED)

    assert hidden(board) == waiting(board, FOLDED)
    [row] = scope.rows()
    assert row.definition is None
    assert row.fingerprint is None

    # A slot hidden by default needs no row to stay hidden.
    scope.clear()
    scope.place(PlaceEntry(entry="balance-week"))
    week = variant(scope, "balance-week")
    scope.place(PlaceDefinition(definition=week, replace="balance-week"))
    assert scope.figure("balance-week").origin == "adjusted"

    board = scope.remove("balance-week")

    assert "balance-week" in hidden(board)
    assert scope.rows() == []


@pytest.fixture
def first_look(scope: Scope) -> Scope:
    """The same board, named for the tests of what it starts with."""
    return scope


def fold(figure: BoardFigure) -> int | None:
    fold: int | None = figure.definition.model_dump()["fold"]
    return fold


def variant(scope: Scope, slug: str = FOLDED, fold: int = 3) -> ChartDefinition:
    return scope.figure(slug).definition.model_copy(update={"fold": fold})


def test_a_board_opens_on_its_first_look_entries_in_catalogue_order(
    scope: Scope,
) -> None:
    board = scope.board()

    slugs = [f.slug for f in board.figures]
    order = [e.slug for e in NETWORK_RECIPES]
    assert slugs == [s for s in order if s in slugs]
    assert slugs
    assert all(f.origin == "catalogue" for f in board.figures)
    assert hidden(board) == waiting(board)
    assert board.name
    assert scope.rows() == []
    found = boards.figure(scope.db, scope.editor, "results", scope.path, slugs[0])
    assert found == board.figures[0]
    with pytest.raises(NotFoundError):
        boards.figure(scope.db, scope.editor, "results", scope.path, "nope")

    picked = {e.slug for e in NETWORK_RECIPES if e.first_look}
    assert {f.slug for f in board.figures} <= picked
    assert {h.slug for h in board.hidden}.isdisjoint(picked)
    assert "emissions" in hidden(board)


def test_the_version_follows_the_record_and_every_placed_one(
    scope: Scope, db: Session
) -> None:
    other = "networks/other.record"
    stamp_example_record(scope.editor.project, other, name="other")
    scope.place(PlaceDefinition(definition=variant(scope)))
    row = scope.rows()[0]
    row.definition = {**row.definition, "networks": [other]}
    db.commit()
    before = scope.board().version
    assert scope.board().version == before

    shutil.rmtree(project_dir(scope.editor.project) / other)
    deleted = scope.board().version
    stamp_example_record(scope.editor.project, scope.path, name="rewritten")

    assert len({before, deleted, scope.board().version}) == 3


def test_skipped_entries_list_unsolved_first(db: Session) -> None:
    record = add_example_project(db, admin_user(db), done=False)
    assert record.project is not None

    board = boards.board(db, editor_access(record.project), "results", record.path)

    assert board.figures == []
    [first, *_] = board.skipped
    assert first.skipped == "UNSOLVED"
    with pytest.raises(UnprocessableError, match=f"Item 0.*{first.slug}.*UNSOLVED"):
        boards.place_charts(
            db,
            editor_access(record.project),
            "results",
            record.path,
            [PlaceEntry(entry=first.slug)],
            None,
        )
    assert db.scalars(select(BoardEntry)).all() == []


def test_a_placement_appends(scope: Scope) -> None:
    before = len(scope.board().figures)

    [placed, pointed] = scope.place(
        PlaceDefinition(definition=variant(scope, fold=5), caption="why"),
        PlaceEntry(entry=SHOWN),
    )

    assert (placed.origin, placed.existing, placed.gist) == ("asked", False, "why")
    assert (pointed.entry_id, pointed.existing) == (SHOWN, True)
    figures = scope.board().figures
    assert len(figures) == before + 1
    assert figures[-1].entry_id == placed.entry_id
    found = boards.figure(
        scope.db, scope.editor, "results", scope.path, placed.entry_id
    )
    assert found == figures[-1]
    assert found.definition == variant(scope, fold=5)

    # A stored patch the figure no longer matches still reads.
    row = scope.rows()[0]
    row.definition = {**row.definition, "echarts": DEAD_PATCH}
    scope.db.commit()
    assert scope.figure(placed.entry_id).definition.echarts == DEAD_PATCH


DEAD_PATCH = {"series": [{"name": "AC", "lineStyle": {"width": 6}}]}


def test_a_refused_item_keeps_the_whole_batch_off_the_board(scope: Scope) -> None:
    good = PlaceDefinition(definition=variant(scope))
    other = variant(scope, fold=4)
    refused: list[tuple[PlaceItem, type[Exception], str | None]] = [
        (
            PlaceDefinition(
                definition=other.model_copy(update={"echarts": DEAD_PATCH})
            ),
            UnprocessableError,
            "draws no series named 'AC'",
        ),
        (
            PlaceDefinition(
                definition=other.model_copy(update={"networks": ["other.record"]})
            ),
            NotFoundError,
            None,
        ),
        (PlaceDefinition(definition=other, replace="nope"), NotFoundError, "nope"),
        (PlaceDefinition(definition=grid()), UnprocessableError, "inputs="),
        *(
            (
                PlaceEntry(entry=entry),
                NotFoundError,
                r"Item 1 points at .*not on the board",
            )
            for entry in ("nope", str(uuid.uuid4()))
        ),
    ]

    for item, error, message in refused:
        with pytest.raises(error, match=message):
            scope.place(good, item)
        assert scope.rows() == [], item


def test_a_replacement_takes_the_place_of_what_it_replaces(scope: Scope) -> None:
    slugs = [f.slug for f in scope.board().figures]
    original = scope.figure(FOLDED).definition

    [placed] = scope.place(PlaceDefinition(definition=variant(scope), replace=FOLDED))

    assert (placed.entry_id, placed.origin) == (FOLDED, "adjusted")
    assert [f.slug for f in scope.board().figures] == slugs
    assert fold(scope.figure(FOLDED)) == 3

    scope.place(PlaceDefinition(definition=original, replace=FOLDED))
    assert scope.rows() == []

    [first, second] = scope.place(
        PlaceDefinition(definition=variant(scope, fold=3)),
        PlaceDefinition(definition=variant(scope, fold=4)),
    )
    ids = [f.entry_id for f in scope.board().figures]
    assert ids[-2:] == [first.entry_id, second.entry_id]

    [placed] = scope.place(
        PlaceDefinition(definition=variant(scope, fold=5), replace=first.entry_id)
    )

    assert (placed.entry_id, placed.origin) == (first.entry_id, "adjusted")
    assert [f.entry_id for f in scope.board().figures] == ids
    assert fold(scope.figure(first.entry_id)) == 5


def test_pointing_at_a_figure_shows_it_and_writes_no_definition(scope: Scope) -> None:
    """By its entry or by an equal definition, shown, hidden or hidden by default."""
    folded = PlaceDefinition(definition=scope.figure(FOLDED).definition)
    shown = PlaceDefinition(definition=scope.figure(SHOWN).definition)
    for slug, hide_first, item in (
        (FOLDED, False, PlaceEntry(entry=FOLDED)),
        (FOLDED, False, folded),
        (SHOWN, True, PlaceEntry(entry=SHOWN)),
        (SHOWN, True, shown),
    ):
        if hide_first:
            scope.remove(slug)

        [placed] = scope.place(item)

        assert (placed.entry_id, placed.existing) == (slug, True)
        assert placed.origin == "catalogue"
        assert hidden(scope.board()) == waiting(scope.board())
        assert scope.rows() == []

    [placed] = scope.place(PlaceEntry(entry="emissions"))
    assert (placed.entry_id, placed.existing) == ("emissions", True)
    assert "emissions" not in hidden(scope.board())


def test_pointing_at_a_placed_or_adjusted_figure_returns_it(scope: Scope) -> None:
    [first, _] = scope.place(
        PlaceDefinition(definition=variant(scope)),
        PlaceDefinition(definition=variant(scope, fold=4), replace=FOLDED),
    )
    before = [r.id for r in scope.rows()]

    [asked, adjusted] = scope.place(
        PlaceEntry(entry=first.entry_id), PlaceEntry(entry=FOLDED)
    )

    assert (asked.entry_id, asked.origin, asked.existing) == (
        first.entry_id,
        "asked",
        True,
    )
    assert (adjusted.origin, adjusted.existing) == ("adjusted", True)
    assert [r.id for r in scope.rows()] == before


def test_placing_a_stale_slug_overrides_fingerprint_keeps_the_override(
    scope: Scope,
) -> None:
    definition = variant(scope)
    stale = scope.new_row_for_test(definition)

    scope.place(PlaceDefinition(definition=definition))

    kept = next(r for r in scope.rows() if r.id == stale)
    assert kept.slug == "gone"
    assert kept.definition is not None
    assert kept.fingerprint is None


def grid(path: str = "data/buses.csv") -> ChartDefinition:
    return parse_definition({"source": "grid", "query": {}, "files": [path]})


def test_an_item_is_either_a_definition_or_an_entry() -> None:
    adapter = TypeAdapter(PlaceItem)
    definition = grid().model_dump(mode="json")

    for item in (
        {"definition": definition, "entry": SHOWN},
        {"entry": SHOWN, "caption": "x"},
        {"entry": ""},
    ):
        with pytest.raises(ValidationError):
            adapter.validate_python(item)
    assert adapter.validate_python({"definition": definition})
