import { Banner, Button, useToast } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { redirectToLogin, sessionQueryKey, useSession } from './session';

/** Warn this long before the session ends (UI plan 0.4: T-2 min, SC 2.2.1). */
export const WARNING_MS = 2 * 60_000;

/** Time left until `expiresAt`, ticking every second once inside the warning window. */
function useRemaining(expiresAt: string): number {
  const expires = new Date(expiresAt).getTime();
  const [now, setNow] = useState(() => Date.now());
  const remaining = expires - now;

  useEffect(() => {
    // Far from expiry: one timer to the start of the warning window. Inside it: tick every second.
    const delay = remaining > WARNING_MS ? remaining - WARNING_MS : 1000;
    const handle = setTimeout(() => setNow(Date.now()), Math.min(delay, 2 ** 31 - 1));
    return () => clearTimeout(handle);
  }, [remaining]);

  return remaining;
}

/**
 * Session-expiry warning (T0.43). Shows an alert with "Stay signed in" two minutes before `expiresAt`;
 * staying signed in refetches `/auth/session`, which slides the BFF idle expiry. When time runs out the user is
 * sent to login, returning to the same URL.
 */
export function SessionExpiryWarning() {
  const { t } = useTranslation();
  const session = useSession();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const remaining = useRemaining(session.expiresAt);
  const [extending, setExtending] = useState(false);

  useEffect(() => {
    if (remaining <= 0) redirectToLogin();
  }, [remaining]);

  if (remaining > WARNING_MS || remaining <= 0) return null;
  const seconds = Math.ceil(remaining / 1000);

  const stay = async () => {
    setExtending(true);
    try {
      await queryClient.refetchQueries({ queryKey: sessionQueryKey, exact: true });
      toast({ tone: 'success', title: t('session.extended') });
    } finally {
      setExtending(false);
    }
  };

  return (
    <div className="fixed top-16 left-1/2 -translate-x-1/2 z-40 w-[min(40rem,calc(100vw-2rem))] signature bg-surface">
      <Banner
        tone="warning"
        role="alert"
        title={t('session.expiringTitle')}
        actions={
          <Button variant="primary" onPress={() => void stay()} isPending={extending}>
            {t('session.staySignedIn')}
          </Button>
        }
      >
        {t('session.expiringBody', { count: seconds })}
      </Banner>
    </div>
  );
}
