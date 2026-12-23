"""Write docs/chart-reference.md, the chart reference read off the schemas.

The text comes from `pypsa_app.backend.services.charts.reference`, which the
assistant's `chart_reference` tool reads too.
"""

import logging
from pathlib import Path

from pypsa_app.backend.services.charts.reference import page as generate_docs

ROOT = Path(__file__).parent.parent
OUT = ROOT / "docs" / "chart-reference.md"
logger = logging.getLogger(__name__)

__all__ = ["OUT", "generate_docs"]

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    text = generate_docs()
    if not OUT.exists() or OUT.read_text(encoding="utf-8") != text:
        OUT.write_text(text, encoding="utf-8")
        logger.info("Updated %s", OUT.relative_to(ROOT))
