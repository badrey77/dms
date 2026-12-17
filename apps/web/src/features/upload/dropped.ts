import type { PickedFile } from './uploader';

/** True for a drag that carries files from the desktop (not one of the app's own rows, which carry the DMS item type). */
export const hasFiles = (dt: DataTransfer | null): boolean => !!dt && [...dt.types].includes('Files');

interface FsEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (ok: (f: File) => void, fail: (e: unknown) => void) => void;
  createReader?: () => { readEntries: (ok: (e: FsEntry[]) => void, fail: (e: unknown) => void) => void };
}

const readAll = async (dir: FsEntry): Promise<FsEntry[]> => {
  const reader = dir.createReader!();
  const out: FsEntry[] = [];
  for (;;) {
    const batch = await new Promise<FsEntry[]>((ok, fail) => reader.readEntries(ok, fail));
    if (!batch.length) return out;
    out.push(...batch);
  }
};

async function walk(entry: FsEntry, prefix: string, out: PickedFile[]): Promise<void> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((ok, fail) => entry.file!(ok, fail));
    out.push({ file, relativePath: prefix ? `${prefix}/${entry.name}` : undefined });
  } else if (entry.isDirectory && entry.createReader) {
    for (const child of await readAll(entry)) await walk(child, prefix ? `${prefix}/${entry.name}` : entry.name, out);
  }
}

/** Files dropped from the desktop; a dropped folder is walked and keeps its relative paths. */
export async function readDropped(dt: DataTransfer): Promise<PickedFile[]> {
  const items = [...dt.items];
  const entries = items.map((i) => (i.kind === 'file' ? ((i as DataTransferItem & { webkitGetAsEntry?: () => FsEntry | null }).webkitGetAsEntry?.() ?? null) : null));
  if (!entries.some(Boolean)) return [...dt.files].map((file) => ({ file }));
  const out: PickedFile[] = [];
  for (const entry of entries) if (entry) await walk(entry, '', out);
  return out;
}

/** Files from a folder `<input webkitdirectory>`: `webkitRelativePath` keeps `Folder/sub/file.pdf`. */
export const fromInput = (files: FileList | null): PickedFile[] =>
  [...(files ?? [])].map((file) => ({ file, relativePath: file.webkitRelativePath || undefined }));
