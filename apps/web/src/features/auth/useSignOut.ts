import { useLogout, type LogoutResult } from '@dms/api-client';
import { useToast } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

/**
 * Logout (T0.43): `POST /auth/logout` (the fetcher adds `X-CSRF-Token` from the `dms_csrf` cookie), then either
 * follow the IdP end-session URL the BFF returns or show the signed-out page.
 */
export function useSignOut() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const mutation = useLogout({
    mutation: {
      onSuccess: (data: LogoutResult | void) => {
        queryClient.clear();
        if (data && typeof data.redirectUrl === 'string' && data.redirectUrl) {
          window.location.assign(data.redirectUrl);
        } else {
          void navigate('/signed-out', { replace: true });
        }
      },
      onError: () => toast({ tone: 'danger', title: t('user.signOutFailed') }),
    },
  });

  return { signOut: () => mutation.mutate(), isPending: mutation.isPending };
}
