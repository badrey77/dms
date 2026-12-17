import { OCR_LANGUAGE_CHOICES, getFolderWithEtag, renameFolder } from '@dms/api-client';
import { Banner, Button, Dialog, Option, Select, Spinner, useToast } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { invalidateFolder } from '../documents/queries';

const INHERIT = 'inherit';

/**
 * Folder settings: the OCR language of this folder (T8.44, `PATCH /folders/{id}` with `ocrLanguage`; If-Match). "Inherited" clears it:
 * the nearest parent's setting, then the workspace default apply. Uploads into the folder (and its subfolders) use it unless the upload
 * drawer picks another language.
 */
export function FolderOcrDialog({ folderId, folderName, onClose }: { folderId: string; folderName: string; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const folder = useQuery({ queryKey: ['folder-etag', folderId], queryFn: ({ signal }) => getFolderWithEtag(folderId, signal), gcTime: 0 });
  const [choice, setChoice] = useState<string | null>(null);
  const current = folder.data?.data.ocrLanguage ?? INHERIT;
  const value = choice ?? current;

  const save = useMutation({
    mutationFn: () => renameFolder(folderId, { ocrLanguage: value === INHERIT ? null : value }, folder.data?.etag ? { headers: { 'If-Match': folder.data.etag } } : undefined),
    onSuccess: async () => {
      await invalidateFolder(qc, folderId);
      toast({ tone: 'success', title: t('ocr.folderSaved', { name: folderName }) });
      onClose();
    },
  });

  const items = [{ id: INHERIT, label: t('ocr.languages.inherit') }, ...OCR_LANGUAGE_CHOICES.map((id) => ({ id: id as string, label: t(`ocr.languages.${id}`) }))];
  return (
    <Dialog title={t('ocr.folderTitle', { folder: folderName })} isOpen onOpenChange={(open) => !open && onClose()}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <p className="m-0 text-fg">{t('ocr.folderHelp')}</p>
        {folder.isPending ? (
          <Spinner label={t('browse.loadingFolder')} />
        ) : folder.error ? (
          <Banner tone="danger">{problemMessage(folder.error, t)}</Banner>
        ) : (
          <Select label={t('ocr.language')} selectedKey={value} onSelectionChange={(k) => setChoice(String(k))} items={items}>
            {(o) => <Option id={o.id}>{o.label}</Option>}
          </Select>
        )}
        {save.error && (
          <Banner tone="danger" role="alert">
            {problemMessage(save.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={save.isPending} isDisabled={!folder.data || value === current}>
            {t('ocr.save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
