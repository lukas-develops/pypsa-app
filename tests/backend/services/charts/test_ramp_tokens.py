"""The ramps an input query names are the ramps the frontend tokens carry."""

import json
from pathlib import Path
from typing import get_args

from pypsa_app.backend.schemas.chart_inputs import Ramp

TOKENS = Path(__file__).parents[4] / "frontend/app/src/lib/registry/chart-tokens.json"


def test_every_ramp_has_tokens_in_both_themes() -> None:
    tokens = json.loads(TOKENS.read_text())
    for theme in ("light", "dark"):
        assert set(tokens[theme]["ramps"]) == set(get_args(Ramp))
