"""Generates the Phase 8 demo fixtures (committed outputs; re-run only to change them).

    pip install pillow arabic-reshaper python-bidi
    python tools/demo/fixtures/make_phase8_fixtures.py [--out tools/demo/fixtures]

- scan-contract-300dpi.tif  A4, 300 dpi, 1-bit CCITT G4: an English service agreement, rendered, then skewed 1.4
                            degrees with salt-and-pepper noise (what `cleanup` straightens and `ocr` reads).
- scan-arabic-letter.tif    Same treatment for an Arabic business letter. Arabic is shaped with arabic-reshaper and
                            reordered with python-bidi (pure Python), so no libraqm is needed to render it.
- memo.docx                 A one-page memo (hand-written OOXML, no dependency) for the Gotenberg conversion.

The scans use Windows fonts (Times New Roman, Arial); on another OS point FONT_LATIN / FONT_ARABIC at any
font that covers Latin / Arabic letters (for example Noto Naskh Arabic).
"""

from __future__ import annotations

import argparse
import os
import random
import zipfile

import arabic_reshaper
from bidi.algorithm import get_display
from PIL import Image, ImageDraw, ImageFont

FONT_LATIN = os.environ.get("FONT_LATIN", "C:/Windows/Fonts/times.ttf")
FONT_ARABIC = os.environ.get("FONT_ARABIC", "C:/Windows/Fonts/arial.ttf")
W, H, DPI = 2480, 3508, 300

CONTRACT = [
    ("SERVICE AGREEMENT", 70, True),
    ("", 40, False),
    ("This Service Agreement is entered into on 17 December 2026 between Acme SA, a company", 46, False),
    ("registered in Casablanca (the Client), and Northwind Logistics Ltd (the Supplier).", 46, False),
    ("", 30, False),
    ("1. Services. The Supplier shall provide warehouse and transport services as described in", 46, False),
    ("Schedule A for a period of twelve months from the effective date.", 46, False),
    ("", 30, False),
    ("2. Payment. The Client shall pay all undisputed invoices within thirty days of receipt.", 46, False),
    ("Late payments bear interest at two percent per month.", 46, False),
    ("", 30, False),
    ("3. Confidentiality. Each party shall keep the terms of this Agreement and all business", 46, False),
    ("information received from the other party strictly confidential.", 46, False),
    ("", 30, False),
    ("4. Termination. Either party may terminate this Agreement with ninety days written notice.", 46, False),
    ("", 60, False),
    ("Signed for Acme SA: ____________________      Signed for Northwind: ____________________", 46, False),
]

ARABIC_LETTER = [
    "الدار البيضاء، 17 دجنبر 2026",
    "",
    "إلى السيد مدير شركة النور للتجارة",
    "",
    "الموضوع: طلب عرض أسعار",
    "رقم المرجع: REF-2026-0417",
    "",
    "تحية طيبة وبعد،",
    "",
    "نود أن نطلب منكم عرض أسعار لتوريد معدات مكتبية وفق الشروط المرفقة.",
    "نرجو الرد على هذا الطلب في أقرب وقت ممكن.",
    "",
    "وتفضلوا بقبول فائق الاحترام والتقدير.",
    "",
    "المدير العام",
]


def finish(page: Image.Image, skew: float, seed: int, path: str) -> None:
    rnd = random.Random(seed)
    page = page.rotate(skew, resample=Image.Resampling.BICUBIC, fillcolor=255)
    px = page.load()
    for _ in range(2500):  # salt-and-pepper specks
        x, y = rnd.randrange(W), rnd.randrange(H)
        px[x, y] = 0 if rnd.random() < 0.55 else 255
    page.convert("1").save(path, compression="group4", dpi=(DPI, DPI))
    print(f"{path}: {os.path.getsize(path)} bytes")


def contract(path: str) -> None:
    page = Image.new("L", (W, H), 255)
    d = ImageDraw.Draw(page)
    y = 330
    for text, size, bold in CONTRACT:
        font = ImageFont.truetype(FONT_LATIN.replace("times.ttf", "timesbd.ttf") if bold else FONT_LATIN, size)
        if bold:
            d.text(((W - d.textlength(text, font=font)) / 2, y), text, font=font, fill=0)
        else:
            d.text((260, y), text, font=font, fill=0)
        y += size + 34
    finish(page, 1.4, 8, path)


def arabic_letter(path: str) -> None:
    page = Image.new("L", (W, H), 255)
    d = ImageDraw.Draw(page)
    font = ImageFont.truetype(FONT_ARABIC, 56)
    y = 420
    for line in ARABIC_LETTER:
        if line:
            visual = get_display(arabic_reshaper.reshape(line))
            d.text((W - 260 - d.textlength(visual, font=font), y), visual, font=font, fill=0)
        y += 150
    finish(page, -1.1, 11, path)


MEMO = [
    "Internal memo",
    "To: All staff",
    "From: Operations",
    "Subject: Warehouse inventory count on Friday",
    "The annual inventory count takes place this Friday. Please complete your open orders by Thursday evening.",
]


def memo(path: str) -> None:
    def para(t: str, bold: bool = False) -> str:
        rpr = "<w:rPr><w:b/><w:sz w:val=\"32\"/></w:rPr>" if bold else ""
        return f"<w:p><w:r>{rpr}<w:t xml:space=\"preserve\">{t}</w:t></w:r></w:p>"

    body = "".join(para(t, i == 0) for i, t in enumerate(MEMO))
    files = {
        "[Content_Types].xml": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        "_rels/.rels": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        "word/document.xml": f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>{body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>',
    }
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in files.items():
            info = zipfile.ZipInfo(name, (2026, 12, 17, 0, 0, 0))
            z.writestr(info, data)
    print(f"{path}: {os.path.getsize(path)} bytes")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.dirname(os.path.abspath(__file__)))
    args = ap.parse_args()
    contract(os.path.join(args.out, "scan-contract-300dpi.tif"))
    arabic_letter(os.path.join(args.out, "scan-arabic-letter.tif"))
    memo(os.path.join(args.out, "memo.docx"))
