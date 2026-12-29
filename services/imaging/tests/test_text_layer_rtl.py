"""Right-to-left text layers: words, letters and page text in logical order.

corpus/arabic-text.pdf was printed by headless Chromium (a right-to-left HTML page, Arial): pdfium returns some of
its Arabic words with the letters reversed and its Latin run as "-2024-0042INV".
"""

from __future__ import annotations

import hashlib
from pathlib import Path

from fastapi.testclient import TestClient

from dms_imaging import engine as eng
from dms_imaging.app import create_app
from dms_imaging.bidi import Glyph, base_forms, logical_order, word_text
from dms_imaging.settings import Settings
from dms_imaging.store import MemoryStore

FIXTURE = Path(__file__).parent / "corpus" / "arabic-text.pdf"

LINES = [
    "رقم الفاتورة: INV-2024-0042",
    "شركة الأمل للتجارة",
    "لا إله",
    "العدد: ١٢٣٤",
    "سنة 2024",
]
LTR_WORDS = {"INV-2024-0042", "١٢٣٤", "2024"}


def test_arabic_page_reads_in_logical_order() -> None:
    with eng.Document(str(FIXTURE), Settings()) as doc:
        page = doc.text_layer(1, 10_000, 100_000)
    assert page.text == "\n".join(LINES)
    assert [w.t for w in page.words] == " ".join(LINES).split(" ")
    assert page.dir == "rtl"
    assert [w.d for w in page.words] == ["ltr" if w.t in LTR_WORDS else "rtl" for w in page.words]
    # Boxes stay where the words are printed: the label is right of its value.
    number, label = page.words[2], page.words[1]
    assert number.x + number.w <= label.x + 0.005


def test_caps_keep_the_first_words_in_logical_order() -> None:
    with eng.Document(str(FIXTURE), Settings()) as doc:
        page = doc.text_layer(1, 4, 100_000)
    assert page.truncated and page.text == LINES[0] + "\nشركة"


def test_endpoint_sends_directions() -> None:
    store = MemoryStore()
    key = f"tenants/0190a8e2-7c4b-7def-8abc-00000000000a/sha256/ab/cd/{hashlib.sha256(b'ar').hexdigest()}"
    store.add("dms-primary", key, FIXTURE.read_bytes())
    res = TestClient(create_app(Settings(), store=store)).post("/text-layer", json={"source": {"bucket": "dms-primary", "key": key}})
    assert res.status_code == 200, res.text
    page = res.json()["pages"][0]
    assert page["dir"] == "rtl" and page["words"][0]["d"] == "rtl"


def glyphs(*chars: tuple[str, float, float]) -> list[Glyph]:
    return [Glyph(*c) for c in chars]


def test_lam_alef_is_never_split_or_swapped() -> None:
    # One ligature glyph mapped to two characters (same box), in either order.
    for pair in (("ل", "ا"), ("ا", "ل")):
        assert word_text(glyphs((pair[0], 10, 20), (pair[1], 10, 20)), "rtl") == "لا"
    # The ligature as one presentation form.
    assert word_text(glyphs(("\ufefb", 10, 20)), "rtl") == "لا"
    assert word_text(glyphs(("\ufef7", 10, 20), ("\ufee9", 0, 10)), "rtl") == "لأه"


def test_presentation_forms_become_base_letters() -> None:
    assert base_forms("\ufeb7\ufeae\ufedb\ufe94") == "شركة"
    assert base_forms("INV ١٢ ﷲ") == "INV ١٢ الله"
    assert " " not in base_forms("\ufdfa")


def test_marks_and_boxless_characters_stay_with_their_letter() -> None:
    # Fatha drawn over the right-hand letter, listed last by the PDF.
    assert word_text(glyphs(("ب", 0, 10), ("ك", 10, 20), ("\u064e", 14, 16)), "rtl") == "ك\u064eب"
    assert word_text([Glyph("ك", 10, 20), Glyph("x", None, None), Glyph("ب", 0, 10)], "rtl") == "كبx"


def test_runs_of_the_other_direction_keep_their_order() -> None:
    items = [("Trading", 1), ("Acme", 0), ("المورد", 3), ("شركة", 2)]
    order = logical_order(items, "rtl", lambda i: i[1], lambda i: i[0])
    assert [t for t, _ in order] == ["المورد", "شركة", "Acme", "Trading"]
