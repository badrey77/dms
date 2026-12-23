import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';

export interface CertificateData {
  certificateNo: string;
  documentId: string;
  documentName: string;
  folderPath: string | null;
  templateName: string | null;
  wasRecord: boolean;
  scheduleCode: string;
  scheduleName: string | null;
  action: string;
  dueAt: Date;
  disposedAt: Date;
  batchCode: string;
  batchId: string;
  requestedBy: string | null;
  approvedBy: string | null;
  autoApproved: boolean;
  versions: { versionNo: number; sha256: string; filename: string | null; sizeBytes: number | null }[];
  pageCount: number;
}

/** The standard PDF fonts only encode Latin-1: anything else (Arabic names ...) is shown as `?` in the PDF; the stub in the database keeps the exact text. */
const safe = (s: string): string => [...s].map((c) => (c.charCodeAt(0) >= 32 && c.charCodeAt(0) <= 255 && !(c.charCodeAt(0) >= 127 && c.charCodeAt(0) < 160) ? c : '?')).join('');

/** Certificate of destruction (T15.02): one A4 page of facts about what was destroyed, when, under which schedule and approval. */
export async function renderCertificate(d: CertificateData): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Certificate of destruction ${d.certificateNo}`);
  pdf.setProducer('DMS');
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const mono = await pdf.embedFont(StandardFonts.Courier);
  let page: PDFPage = pdf.addPage([595, 842]);
  let y = 790;
  const left = 56;
  const width = 595 - 2 * left;
  const next = (h: number): void => {
    y -= h;
    if (y < 60) {
      page = pdf.addPage([595, 842]);
      y = 790;
    }
  };
  const text = (s: string, font: PDFFont, size: number, x = left): void => {
    const t = safe(s);
    // Wrap on width.
    const words = t.split(' ');
    let line = '';
    for (const w of words) {
      const cand = line ? `${line} ${w}` : w;
      if (font.widthOfTextAtSize(cand, size) > width - (x - left) && line) {
        page.drawText(line, { x, y, size, font, color: rgb(0.1, 0.1, 0.1) });
        next(size + 4);
        line = w;
      } else line = cand;
    }
    page.drawText(line, { x, y, size, font, color: rgb(0.1, 0.1, 0.1) });
    next(size + 6);
  };
  const row = (label: string, value: string): void => {
    page.drawText(safe(label), { x: left, y, size: 9, font: bold, color: rgb(0.35, 0.35, 0.35) });
    text(value, regular, 10, left + 140);
  };
  text('Certificate of destruction', bold, 22);
  text(`No. ${d.certificateNo}`, regular, 11);
  next(8);
  text('This certifies that the content of the document below was permanently destroyed under its retention schedule. Only the metadata stub shown here and the audit trail are kept.', regular, 10);
  next(8);
  row('Document', d.documentName);
  row('Document ID', d.documentId);
  if (d.folderPath) row('Folder', d.folderPath);
  if (d.templateName) row('Type', d.templateName);
  row('Declared record', d.wasRecord ? 'Yes' : 'No');
  row('Retention schedule', d.scheduleName ? `${d.scheduleCode} - ${d.scheduleName}` : d.scheduleCode);
  row('Action', d.action);
  row('Disposition due', d.dueAt.toISOString());
  row('Destroyed on', d.disposedAt.toISOString());
  row('Batch', `${d.batchCode} (${d.batchId})`);
  row('Requested by', d.requestedBy ?? 'system');
  row('Approved by', d.autoApproved ? 'Automatically (schedule needs no approval)' : (d.approvedBy ?? 'unknown'));
  row('Versions destroyed', String(d.versions.length));
  row('Pages destroyed', String(d.pageCount));
  next(6);
  text('Destroyed originals (SHA-256)', bold, 11);
  for (const v of d.versions) {
    text(`Version ${v.versionNo}${v.filename ? ` - ${v.filename}` : ''}${v.sizeBytes != null ? ` - ${v.sizeBytes} bytes` : ''}`, regular, 9);
    text(v.sha256, mono, 8);
  }
  next(10);
  text('Storage objects that no other document references are removed from storage by the garbage collector after its grace period. Objects shared with a live document are kept for that document.', regular, 9);
  return pdf.save();
}
