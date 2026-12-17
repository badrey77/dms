"""Generates the Phase 9 demo invoices (committed outputs; re-run only to change them).

    pip install pillow
    python tools/demo/fixtures/make_phase9_fixtures.py [--out tools/demo/fixtures/invoices]

Five A4 scans at 300 dpi, English. Four are clean (black on white, large type). invoice-5-degraded.png has the vendor
line printed in faint small type with noise and blur, so OCR reads it with low confidence and the document waits in review.
Lines follow the demo template hints: "Invoice No: ...", "Vendor: ...", "Date: ...", "Total: ...".
Windows font by default; set FONT_LATIN to any TrueType font elsewhere.
"""

from __future__ import annotations

import argparse
import os
import random

from PIL import Image, ImageDraw, ImageFilter, ImageFont

FONT = os.environ.get("FONT_LATIN", "C:/Windows/Fonts/arial.ttf")
W, H = 2480, 3508

INVOICES = [
    ("invoice-1.png", "INV-2026-0101", "Globex SARL", "05/03/2026", "1 250,00", False),
    ("invoice-2.png", "INV-2026-0102", "Initech Maroc", "12/03/2026", "480,50", False),
    ("invoice-3.png", "INV-2026-0103", "Northwind Logistics", "19/03/2026", "2 300,00", False),
    ("invoice-4.png", "INV-2026-0104", "Umbrella Services", "27/03/2026", "1 075,00", False),
    ("invoice-5-degraded.png", "INV-2026-0105", "Acme SA", "02/04/2026", "3 400,00", True),
]


def render(name, number, vendor, date, total, degraded, out):
    img = Image.new("L", (W, H), 255)
    d = ImageDraw.Draw(img)
    big, mid = ImageFont.truetype(FONT, 90), ImageFont.truetype(FONT, 64)
    d.text((200, 220), "INVOICE", font=big, fill=0)
    d.text((200, 520), f"Invoice No: {number}", font=mid, fill=0)
    if degraded:
        faint = ImageFont.truetype(FONT, 40)
        d.text((200, 700), f"Vendor: {vendor}", font=faint, fill=170)
    else:
        d.text((200, 700), f"Vendor: {vendor}", font=mid, fill=0)
    d.text((200, 880), f"Date: {date}", font=mid, fill=0)
    d.text((200, 1200), "Consulting services, March", font=mid, fill=0)
    d.text((200, 1500), f"Total: {total}", font=big, fill=0)
    if degraded:
        rnd = random.Random(9)
        for _ in range(60000):
            x, y = rnd.randrange(150, 1400), rnd.randrange(660, 780)
            d.point((x, y), fill=rnd.choice((0, 120, 255)))
        region = img.crop((150, 660, 1400, 780)).filter(ImageFilter.GaussianBlur(2.2))
        img.paste(region, (150, 660))
    img.save(os.path.join(out, name), dpi=(300, 300))


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "invoices"))
    a = p.parse_args()
    os.makedirs(a.out, exist_ok=True)
    for row in INVOICES:
        render(*row, a.out)
        print("wrote", row[0])
