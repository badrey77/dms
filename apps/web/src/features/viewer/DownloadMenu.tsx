import { contentUrl, useListDocumentVersions } from '@dms/api-client';
import { Button, Icon, Menu, MenuItem, MenuSeparator } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { useContentView } from './redaction/RedactionContext';

/**
 * Starts a download without leaving the page: `content?disposition=attachment` answers 302 to a presigned URL whose
 * `Content-Disposition: attachment` makes the browser save the file. (Never client-side routed: it is an API URL.)
 */
export function startDownload(url: string) {
  if (import.meta.env.VITE_MOCK === '1') {
    void mockDownload(url);
    return;
  }
  clickLink(url, '');
}

function clickLink(href: string, filename: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * Mock build only: browsers do not send `<a download>` requests through the MSW service worker, so fetch the file
 * (through MSW, which also records the audit event) and save the blob under the server's filename.
 */
async function mockDownload(url: string) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) return;
  const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'download';
  const href = URL.createObjectURL(await res.blob());
  clickLink(href, decodeURIComponent(name));
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export interface DownloadMenuProps {
  documentId: string;
  /** The version on screen: "Original" downloads its file. */
  viewingVersionNo: number;
  currentVersionNo: number | null;
}

/** "Download ▾" (T3.42): Original (the version on screen), or any specific version. Audited server-side. */
export function DownloadMenu({ documentId, viewingVersionNo, currentVersionNo }: DownloadMenuProps) {
  const { t } = useTranslation();
  const { variant } = useContentView();
  const versions = useListDocumentVersions(documentId);
  const items = versions.data?.items ?? [];
  return (
    <Menu
      aria-label={t('download.menu')}
      onAction={(key) => {
        const k = String(key);
        const version = k === 'original' ? viewingVersionNo : Number(k.replace('v', ''));
        startDownload(contentUrl(documentId, { version, disposition: 'attachment', variant: version === viewingVersionNo ? variant : undefined }));
      }}
      trigger={
        <Button>
          <Icon name="download" />
          {t('viewer.download')}
          <Icon name="chevron-down" size={14} />
        </Button>
      }
    >
      <MenuItem id="original" textValue={t('download.original')}>
        <Icon name="document" />
        <span className="flex flex-col">
          <span>{t('download.original')}</span>
          <span className="text-xs text-muted">{t('download.originalHint', { n: viewingVersionNo })}</span>
        </span>
      </MenuItem>
      {items.length > 1 && <MenuSeparator />}
      {items.length > 1 &&
        items.map((v) => (
          <MenuItem key={v.id} id={`v${v.versionNo}`} textValue={t('download.version', { n: v.versionNo })}>
            <Icon name="history" />
            {t('download.version', { n: v.versionNo })}
            {v.versionNo === currentVersionNo && <span className="text-xs text-muted">({t('viewer.current')})</span>}
          </MenuItem>
        ))}
    </Menu>
  );
}
