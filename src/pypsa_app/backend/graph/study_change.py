"""The study_change node: make the study's changes in the checkout and run on Go."""

from contextgraph import Interactive, Next, Spawn, Tier
from pypsa_app.backend.graph._reports import DiagnosisReport
from pypsa_app.backend.graph._watch import Watching, WatchReport

node = Interactive(
    id="study_change",
    tier=Tier.STANDARD,
    accepts=Watching,
    next=(Next("chat"),),
    description=(
        "Makes the study's changes in the project's checkout, tests them and "
        "starts the run on the user's Go, once its specs pass. Take it from "
        "study_scope. It is refused where the instance keeps the bundle and "
        "its reviewer: take study_bundle there."
    ),
    spawn=(
        Spawn("diagnosis", blocking=True, report=DiagnosisReport),
        Spawn("watch", blocking=False, report=WatchReport),
    ),
    tools=(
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
    ),
)
