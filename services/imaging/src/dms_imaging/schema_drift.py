"""JSON Schema <-> Pydantic drift check (placeholder for the D-26 pipeline).

Target flow (Phase 1): `@dms/contracts` exports JSON Schema -> copied to `schemas/` ->
`datamodel-code-generator` regenerates `models.py` -> this check fails CI when the committed models
and schemas disagree. Today the models are hand-written, so the check compares the committed
schemas with the schemas Pydantic derives from the models (titles/descriptions ignored).

Usage: `python -m dms_imaging.schema_drift` (check) or `... --write` (refresh committed schemas).
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

from .models import CONTRACT_MODELS

SCHEMA_DIR = Path(__file__).parent / "schemas"
_IGNORED_KEYS = {"title", "description"}


def normalize(node: Any) -> Any:
    if isinstance(node, dict):
        return {k: normalize(v) for k, v in sorted(node.items()) if k not in _IGNORED_KEYS}
    if isinstance(node, list):
        return [normalize(v) for v in node]
    return node


def derived_schema(name: str) -> dict[str, Any]:
    schema = CONTRACT_MODELS[name].model_json_schema(mode="validation")
    schema["$schema"] = "https://json-schema.org/draft/2020-12/schema"
    schema["$id"] = f"https://dms.local/schemas/imaging/{name}.schema.json"
    return schema


def check(schema_dir: Path = SCHEMA_DIR) -> list[str]:
    """Returns human-readable drift messages; empty when models and schemas agree."""
    problems: list[str] = []
    committed = {p.name.removesuffix(".schema.json") for p in schema_dir.glob("*.schema.json")}
    for name in sorted(set(CONTRACT_MODELS) | committed):
        path = schema_dir / f"{name}.schema.json"
        if name not in CONTRACT_MODELS:
            problems.append(f"{path.name}: no Pydantic model")
            continue
        if not path.exists():
            problems.append(f"{path.name}: missing (run with --write)")
            continue
        if normalize(json.loads(path.read_text(encoding="utf-8"))) != normalize(derived_schema(name)):
            problems.append(f"{path.name}: differs from Pydantic model {CONTRACT_MODELS[name].__name__}")
    return problems


def write(schema_dir: Path = SCHEMA_DIR) -> None:
    schema_dir.mkdir(parents=True, exist_ok=True)
    for name in CONTRACT_MODELS:
        text = json.dumps(derived_schema(name), indent=2, sort_keys=True) + "\n"
        (schema_dir / f"{name}.schema.json").write_text(text, encoding="utf-8", newline="\n")


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if "--write" in args:
        write()
        print(f"wrote {len(CONTRACT_MODELS)} schema(s) to {SCHEMA_DIR}")
        return 0
    problems = check()
    for p in problems:
        print(f"schema drift: {p}", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
