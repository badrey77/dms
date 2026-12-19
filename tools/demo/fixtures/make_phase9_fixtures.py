"""Generates the Phase 9 demo invoices (committed outputs; re-run only to change them).

    pip install pillow
    python tools/demo/fixtures/make_phase9_fixtures.py [--out tools/demo/fixtures/invoices]

Five A4 scans at 300 dpi, English. Four are clean (black on white, large type). invoice-5-degraded.png has the vendor
name as a low-resolution print (the "Vendor:" label stays sharp, the name is pixelated 7x): OCR still reads "Acme SA",
with about 68% confidence (Tesseract in the imaging sidecar), below the template's 0.8, so the document waits in review
with LOW_CONFIDENCE on vendor and a reviewer can capture the name with a click. Measured on the real stack: a faint
(light grey) line disappears in the cleanup binarization and gives REQUIRED_MISSING instead, as does damage to the label.
Amounts avoid a leading "1" group: "1 250,00" and "1250,00" read at 70% and 0% (the amount then needs review).
Lines follow the demo template hints: "Invoice No: ...", "Vendor: ...", "Date: ...", "Total: ...".
Windows font by default; set FONT_LATIN to any TrueType font elsewhere.
"""

from __future__ import annotations

import argparse
import os

from PIL import Image, ImageDraw, ImageFont

FONT = os.environ.get("FONT_LATIN", "C:/Windows/Fonts/arial.ttf")
W, H = 2480, 3508

INVOICES = [
    ("invoice-1.png", "INV-2026-0101", "Globex SARL", "05/03/2026", "2 250,00", False),
    ("invoice-2.png", "INV-2026-0102", "Initech Maroc", "12/03/2026", "480,50", False),
    ("invoice-3.png", "INV-2026-0103", "Northwind Logistics", "19/03/2026", "2 300,00", False),
    ("invoice-4.png", "INV-2026-0104", "Umbrella Services", "27/03/2026", "1075,00", False),
    ("invoice-5-degraded.png", "INV-2026-0105", "Acme SA", "02/04/2026", "3 400,00", True),
]


def render(name, number, vendor, date, total, degraded, out):
    img = Image.new("L", (W, H), 255)
    d = ImageDraw.Draw(img)
    big, mid = ImageFont.truetype(FONT, 90), ImageFont.truetype(FONT, 64)
    d.text((200, 220), "INVOICE", font=big, fill=0)
    d.text((200, 520), f"Invoice No: {number}", font=mid, fill=0)
    d.text((200, 700), "Vendor:", font=mid, fill=0)
    x0 = 200 + int(mid.getlength("Vendor: "))
    d.text((x0, 700), vendor, font=mid, fill=0)
    d.text((200, 880), f"Date: {date}", font=mid, fill=0)
    d.text((200, 1200), "Consulting services, March", font=mid, fill=0)
    d.text((200, 1500), f"Total: {total}", font=big, fill=0)
    if degraded:
        # Low-resolution print of the name only: 7x down (bilinear), then back up (nearest).
        box = (x0 - 10, 680, x0 + 520, 790)
        region = img.crop(box)
        small = region.resize((region.width // 7, region.height // 7), Image.BILINEAR)
        img.paste(small.resize(region.size, Image.NEAREST), box[:2])
    img.save(os.path.join(out, name), dpi=(300, 300))


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "invoices"))
    a = p.parse_args()
    os.makedirs(a.out, exist_ok=True)
    for row in INVOICES:
        render(*row, a.out)
        print("wrote", row[0])
