"""The generated chart reference names every source, form and style knob."""

from pathlib import Path

from pypsa_app.backend.schemas.chart_style import ChartStyle
from pypsa_app.backend.schemas.charts import CHART_VARIANTS
from tools.generate_chart_docs import OUT, generate_docs


def test_the_committed_reference_is_current() -> None:
    assert Path(OUT).read_text(encoding="utf-8") == generate_docs()


def test_the_reference_lists_every_form_and_query_field() -> None:
    text = generate_docs()
    for variant in CHART_VARIANTS:
        for form in variant.FORMS:
            assert f"| `{form}`" in text, (variant.__name__, form)
        query = variant.model_fields["query"].annotation
        for field in query.model_fields:
            assert f"| `{field}` |" in text, (variant.__name__, field)
    for knob in ChartStyle.model_fields:
        assert f"| `{knob}` |" in text, knob
