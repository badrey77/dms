import pytest

from dms_imaging.settings import Settings


def test_defaults_and_overrides() -> None:
    assert Settings.from_env({}).max_pages_per_request == 50
    s = Settings.from_env({"IMAGING_MAX_PAGES_PER_REQUEST": "7", "IMAGING_MAX_BODY_BYTES": "100"})
    assert (s.max_pages_per_request, s.max_body_bytes) == (7, 100)


def test_rejects_non_positive() -> None:
    with pytest.raises(ValueError):
        Settings.from_env({"IMAGING_MAX_IMAGE_PIXELS": "0"})
