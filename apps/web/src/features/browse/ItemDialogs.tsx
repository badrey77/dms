import {
  createFolder,
  etagOf,
  getDocumentWithEtag,
  getFolderWithEtag,
  renameDocument,
  renameFolder,
  type Folder,
  type FolderChildItem,
} from '@dms/api-client';
import { AlertDialog, Button, Dialog, TextField, useToast } from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { isNameConflict, isVersionConflict, problemMessage } from '../../lib/problems';
import { invalidateDocument, invalidateFolder } from '../documents/queries';

interface NameFormProps {
  title: string;
  label: string;
  submitLabel: string;
  initialName: string;
  isPending: boolean;
  error: string | null;
  onSubmit: (name: string) => void;
  onClose: () => void;
}

/** A dialog with one name field. Enter submits; the field error is announced (aria-describedby via RAC). */
function NameDialog({ title, label, submitLabel, initialName, isPending, error, onSubmit, onClose }: NameFormProps) {
  const { t } = useTranslation();
  const [name, setName] = useState(initialName);
  const [touched, setTouched] = useState(false);
  const empty = name.trim().length === 0;
  const fieldError = error ?? (touched && empty ? t('items.nameRequired') : null);

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    setTouched(true);
    if (!empty && !isPending) onSubmit(name.trim());
  };

  return (
    <Dialog title={title} isOpen onOpenChange={(open) => !open && onClose()}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <TextField
          label={label}
          value={name}
          onChange={setName}
          maxLength={255}
          isRequired
          isInvalid={!!fieldError}
          errorMessage={fieldError ?? undefined}
          onFocus={(e) => (e.target as HTMLInputElement).select()}
        />
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button type="submit" variant="primary" isPending={isPending}>
            {submitLabel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export interface NewFolderDialogProps {
  parentId: string;
  onClose: () => void;
  onCreated: (folder: Folder) => void;
}

/** New folder (T1.41): `POST /folders`; a duplicate name shows a field error (409 NAME_CONFLICT). */
export function NewFolderDialog({ parentId, onClose, onCreated }: NewFolderDialogProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const create = useMutation({
    mutationFn: (name: string) => createFolder({ parentId, name }),
    onSuccess: async (folder) => {
      await invalidateFolder(qc, parentId);
      toast({ tone: 'success', title: t('items.folderCreated', { name: folder.name }) });
      onCreated(folder);
    },
  });
  const error = create.error ? (isNameConflict(create.error) ? t('items.nameTaken') : problemMessage(create.error, t)) : null;
  return (
    <NameDialog
      title={t('items.newFolderTitle')}
      label={t('items.folderName')}
      submitLabel={t('items.create')}
      initialName=""
      isPending={create.isPending}
      error={error}
      onSubmit={(name) => create.mutate(name)}
      onClose={onClose}
    />
  );
}

export interface RenameDialogProps {
  /** `etag` (an ETag already read, e.g. by the viewer) wins over `rowVersion` (from a list row). */
  item: Pick<FolderChildItem, 'id' | 'kind' | 'name' | 'rowVersion'> & { etag?: string | null };
  /** Folder whose children list shows the item (refreshed after the rename). */
  parentId: string;
  onClose: () => void;
  onRenamed?: (name: string) => void;
}

/**
 * Rename (F2) with optimistic concurrency: sends `If-Match` with the ETag the user saw (`W/"<rowVersion>"` from the list row
 * or the viewer's ETag, else the one read when the dialog opened). A 412 means someone else changed the item: "This item changed,
 * reload?".
 */
export function RenameDialog({ item, parentId, onClose, onRenamed }: RenameDialogProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [conflict, setConflict] = useState(false);
  // The ETag as of opening the dialog, when the list did not carry one.
  const [openedEtag] = useState(() =>
    item.etag || item.rowVersion != null
      ? Promise.resolve(item.etag || etagOf(item.rowVersion!))
      : (item.kind === 'folder' ? getFolderWithEtag(item.id) : getDocumentWithEtag(item.id)).then((r) => r.etag).catch(() => null),
  );

  const rename = useMutation({
    mutationFn: async (name: string) => {
      const etag = await openedEtag;
      const options = etag ? { headers: { 'If-Match': etag } } : undefined;
      if (item.kind === 'folder') await renameFolder(item.id, { name }, options);
      else await renameDocument(item.id, { name }, options);
      return name;
    },
    onSuccess: async (name) => {
      await Promise.all([
        invalidateFolder(qc, parentId),
        item.kind === 'folder' ? invalidateFolder(qc, item.id) : invalidateDocument(qc, item.id),
      ]);
      toast({ tone: 'success', title: t('items.renamed', { name }) });
      onRenamed?.(name);
      onClose();
    },
    onError: (e) => {
      if (isVersionConflict(e)) setConflict(true);
    },
  });

  if (conflict) {
    return (
      <AlertDialog
        isOpen
        title={t('items.conflictTitle')}
        confirmLabel={t('items.reload')}
        cancelLabel={t('items.cancel')}
        onOpenChange={(open) => !open && onClose()}
        onConfirm={() => {
          void invalidateFolder(qc, parentId);
          if (item.kind === 'document') void invalidateDocument(qc, item.id);
          else void invalidateFolder(qc, item.id);
          onClose();
        }}
      >
        {t('items.conflictBody', { name: item.name })}
      </AlertDialog>
    );
  }

  const error =
    rename.error && !isVersionConflict(rename.error)
      ? isNameConflict(rename.error)
        ? t('items.nameTaken')
        : problemMessage(rename.error, t)
      : null;
  return (
    <NameDialog
      title={t('items.renameTitle', { name: item.name })}
      label={t('items.newName')}
      submitLabel={t('items.rename')}
      initialName={item.name}
      isPending={rename.isPending}
      error={error}
      onSubmit={(name) => (name === item.name ? onClose() : rename.mutate(name))}
      onClose={onClose}
    />
  );
}
