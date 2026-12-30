import { isApiError, reextractText } from '@dms/api-client';
import { useToast } from '@dms/ui';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';

/** `POST /admin/text/reextract` (`admin.pipeline`): one document, or every document when no id is given. */
export function useReextractText() {
  const { t } = useTranslation();
  const { toast } = useToast();
  return useMutation({
    mutationFn: (documentId?: string) => reextractText(documentId ? { documentId } : {}),
    onSuccess: (_d, documentId) => toast({ tone: 'success', title: t(documentId ? 'textReextract.queued' : 'textReextract.queuedAll') }),
    onError: (e) =>
      toast({
        tone: 'danger',
        title: t('textReextract.failed'),
        description: isApiError(e) && e.status === 409 ? t('textReextract.busy') : problemMessage(e, t),
      }),
  });
}
