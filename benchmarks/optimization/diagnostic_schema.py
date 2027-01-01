"""Check the compiler's numeric event stream before attributing benchmark work."""
import json
from pathlib import Path

SCHEMA = json.loads((Path(__file__).resolve().parents[2] / "compiler/diagnostic-schema.json").read_text())
BUILD_PHASES = tuple(SCHEMA["buildPhases"])
FRONTEND_PHASES = tuple(SCHEMA["frontendPhases"])


def checked_events(report):
    if (type(report.get("version")) is not int or report["version"] != SCHEMA["version"]
            or not isinstance(report.get("events"), list)):
        raise ValueError("Unsupported compiler diagnostics")
    for index, event in enumerate(report["events"]):
        kind = event.get("kind") if isinstance(event, dict) else None
        fields = SCHEMA["events"].get(kind) if isinstance(kind, str) else None
        if (fields is None or len(event) != len(fields) + 1
                or not all(type(event.get(key)) is int and abs(event[key]) < 2**53
                           and (domain == "int" or (domain == "uint" and event[key] >= 0))
                           for key, domain in fields.items())):
            raise ValueError(f"Invalid compiler diagnostic at event {index + 1}")
    return report["events"]
