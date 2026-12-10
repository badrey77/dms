import json
from pathlib import Path

from dms_imaging import schema_drift


def test_committed_schemas_match_models() -> None:
    assert schema_drift.check() == []


def test_drift_is_detected(tmp_path: Path) -> None:
    schema_drift.write(tmp_path)
    path = tmp_path / "render-request.schema.json"
    schema = json.loads(path.read_text())
    schema["properties"]["preset"]["enum"] = ["thumb"]
    path.write_text(json.dumps(schema))
    (tmp_path / "orphan.schema.json").write_text("{}")
    problems = schema_drift.check(tmp_path)
    assert any("render-request" in p for p in problems)
    assert any("orphan" in p for p in problems)


def test_titles_and_descriptions_are_ignored(tmp_path: Path) -> None:
    schema_drift.write(tmp_path)
    path = tmp_path / "render-response.schema.json"
    schema = json.loads(path.read_text())
    schema["description"] = "edited prose"
    path.write_text(json.dumps(schema))
    assert schema_drift.check(tmp_path) == []
