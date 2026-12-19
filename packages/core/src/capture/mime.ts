const BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  eml: 'message/rfc822',
  html: 'text/html',
  htm: 'text/html',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
};

/** Declared type of a captured file; only a hint, the `scan` stage sniffs the bytes. */
export function mimeOfFilename(filename: string): string {
  return BY_EXT[filename.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

/** The last path segment, cleaned for use as a document name (no control characters, at most 255 characters). */
export function baseName(path: string): string {
  const leaf = path.replaceAll('\\', '/').split('/').pop() ?? path;
  // eslint-disable-next-line no-control-regex
  const clean = leaf.replace(/[\u0000-\u001f]/g, '').trim();
  return (clean || 'file').slice(-255);
}
