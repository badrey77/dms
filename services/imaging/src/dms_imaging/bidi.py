"""Logical order for the text layer of right-to-left PDFs.

A PDF places glyphs, it does not say in which order they are read, and pdfium's guess over separate text objects is
unreliable for Arabic (letters of a word reversed, "-2024-0042INV"). Where a line has right-to-left characters the order
is therefore rebuilt from the glyph positions: a simplified inverse of the Unicode bidirectional algorithm.
Lines without them are left exactly as pdfium returns them.
"""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from typing import Callable, Literal, Sequence, TypeVar

Direction = Literal["rtl", "ltr"]
T = TypeVar("T")

_RTL = ("R", "AL")
#: Strong left-to-right characters, and digits of every script: both read left to right. The signs written against a
#: number ("50%", "+212") stay with it.
_LTR = ("L", "EN", "AN")
_NUMBER_SIGNS = frozenset("%$€£+#")
_ALEF = frozenset("\u0627\u0622\u0623\u0625")
_LAM = "\u0644"


@dataclass(frozen=True)
class Glyph:
    """One character with the horizontal extent of its box on the displayed page (None: no box)."""

    ch: str
    left: float | None
    right: float | None


def word_direction(text: str) -> Literal["rtl", "ltr"]:
    """The direction of a word by its first strong character (Unicode bidi class R/AL = rtl)."""
    for ch in text:
        bidi = unicodedata.bidirectional(ch)
        if bidi in ("R", "AL"):
            return "rtl"
        if bidi == "L":
            return "ltr"
    return "ltr"


def is_rtl(text: str) -> bool:
    return any(unicodedata.bidirectional(ch) in _RTL for ch in text)


def rtl_count(text: str) -> int:
    return sum(1 for ch in text if unicodedata.bidirectional(ch) in _RTL)


def ltr_count(text: str) -> int:
    return sum(1 for ch in text if unicodedata.bidirectional(ch) == "L")


def base_forms(text: str) -> str:
    """Arabic presentation forms (U+FB50-FDFF, U+FE70-FEFF, lam-alef ligatures included) as base letters."""
    out: list[str] = []
    for ch in text:
        if "\ufb50" <= ch <= "\ufdff" or "\ufe70" <= ch <= "\ufefc":
            base = unicodedata.normalize("NFKC", ch).strip()
            # A few signs stand for whole phrases: those stay as they are, a word holds no spaces.
            if base and " " not in base:
                out.append(base)
                continue
        out.append(ch)
    return "".join(out)


def _strength(text: str) -> Direction | None:
    if is_rtl(text):
        return "rtl"
    if any(unicodedata.bidirectional(ch) in _LTR or ch in _NUMBER_SIGNS for ch in text):
        return "ltr"
    return None


def logical_order(items: Sequence[T], base: Direction, center: Callable[[T], float], text: Callable[[T], str]) -> list[T]:
    """Items of one line (or one word) in reading order: along `base` by position, then every run of the opposite
    direction (with the neutrals inside it) turned back."""
    out = sorted(items, key=center, reverse=base == "rtl")
    i = 0
    while i < len(out):
        if _strength(text(out[i])) not in (None, base):
            end = i
            for j in range(i + 1, len(out)):
                strength = _strength(text(out[j]))
                if strength == base:
                    break
                if strength is not None:
                    end = j
            out[i : end + 1] = out[i : end + 1][::-1]
            i = end
        i += 1
    return out


def word_text(glyphs: Sequence[Glyph], base: Direction) -> str:
    """The characters of one word in logical order, presentation forms decomposed."""
    # Combining marks and characters without a box travel with a letter; they have no position of their own to sort by.
    units: list[list[Glyph]] = []
    loose: list[Glyph] = []
    for g in glyphs:
        if g.left is None or unicodedata.category(g.ch).startswith("M"):
            loose.append(g)
        else:
            units.append([g])
    if not units:
        return base_forms("".join(g.ch for g in glyphs))

    def center(unit: list[Glyph]) -> float:
        return (unit[0].left + unit[0].right) / 2  # type: ignore[operator]

    for mark in loose:
        if mark.left is None or mark.right is None:
            units[-1].append(mark)
        else:
            x = (mark.left + mark.right) / 2
            min(units, key=lambda u: abs(center(u) - x)).append(mark)
    ordered = logical_order(units, base, center, lambda u: u[0].ch)
    # One glyph standing for lam and alef gives both characters the same box: lam is read first.
    for i in range(len(ordered) - 1):
        a, b = ordered[i][0], ordered[i + 1][0]
        if a.ch in _ALEF and b.ch == _LAM and (a.left, a.right) == (b.left, b.right):
            ordered[i], ordered[i + 1] = ordered[i + 1], ordered[i]
    return base_forms("".join(g.ch for unit in ordered for g in unit))
