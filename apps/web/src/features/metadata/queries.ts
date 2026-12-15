import {
  fieldKeyOfPath,
  isApiError,
  linksQueryKey,
  listTemplateSummaries,
  loadMetadata,
  metadataHistoryQueryKey,
  metadataQueryKey,
  templatesQueryKey,
  type MetadataView,
  type WithEtag,
} from '@dms/api-client';
import type { DynamicFormMessages } from '@dms/ui';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { invalidateDocument } from '../documents/queries';

/** `GET /documents/{id}/metadata` (with the template's fields) and its ETag `W/"<metadataVersion>"`. */
export function useMetadata(documentId: string) {
  return useQuery<WithEtag<MetadataView>>({
    queryKey: metadataQueryKey(documentId),
    queryFn: ({ signal }) => loadMetadata(documentId, signal),
  });
}

/** Active templates for the picker. */
export function useTemplates(includeRetired = false) {
  return useQuery({
    queryKey: templatesQueryKey(includeRetired),
    queryFn: ({ signal }) => listTemplateSummaries({ includeRetired }, signal),
    staleTime: 30_000,
  });
}

/**
 * After a metadata write: keep the response (and its new ETag) as the cached metadata, and refresh the document (its
 * `template`), the history, the links and the activity.
 */
export async function afterMetadataWrite(qc: QueryClient, documentId: string, result?: WithEtag<MetadataView>) {
  if (result) qc.setQueryData(metadataQueryKey(documentId), result);
  await Promise.all([
    invalidateDocument(qc, documentId),
    qc.invalidateQueries({ queryKey: metadataHistoryQueryKey(documentId) }),
    qc.invalidateQueries({ queryKey: linksQueryKey(documentId) }),
  ]);
}

/** Field key → message from a 422 `METADATA_INVALID` (`errors[{path: "values.<key>", field, message}]`). */
export function serverFieldErrors(error: unknown, keys: readonly string[]): { byField: Record<string, string>; other: string[] } {
  const byField: Record<string, string> = {};
  const other: string[] = [];
  if (!isApiError(error)) return { byField, other };
  const list = (error.problem.errors as Array<{ path: string; field?: string; message: string }> | undefined) ?? [];
  for (const e of list) {
    const key = fieldKeyOfPath(e.path ?? '', keys, e.field);
    if (key) byField[key] ??= e.message;
    else other.push(e.message);
  }
  return { byField, other };
}

/** The DynamicForm messages in the UI language. */
export function useFormMessages(): DynamicFormMessages {
  const { t, i18n } = useTranslation();
  return useMemo(
    () => ({
      required: (label) => t('form.required', { label }),
      pattern: (label, pattern) => t('form.pattern', { label, pattern }),
      number: (label) => t('form.number', { label }),
      amount: (label) => t('form.amount', { label }),
      min: (label, n) => t('form.min', { label, n }),
      max: (label, n) => t('form.max', { label, n }),
      minLength: (label, n) => t('form.minLength', { label, n }),
      maxLength: (label, n) => t('form.maxLength', { label, n }),
      date: (label) => t('form.date', { label }),
      datetime: (label) => t('form.datetime', { label }),
      option: (label) => t('form.option', { label }),
      summary: (count) => t('form.summary', { count }),
      yes: t('form.yes'),
      no: t('form.no'),
      none: t('form.none'),
      noMatch: t('form.noMatch'),
      remove: (name) => t('form.remove', { name }),
      retired: t('form.retired'),
    }),
    // i18n.language: the messages change with the language.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, i18n.language],
  );
}
