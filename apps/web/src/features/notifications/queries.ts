import {
  getListNotificationsQueryKey,
  listNotifications,
  type ListNotificationsParams,
} from '@dms/api-client';
import { useQuery, type QueryClient } from '@tanstack/react-query';

/** Every notification list key starts with this; `notification.created` on the realtime stream invalidates them. */
export const NOTIFICATION_KEY_PREFIX = '/api/v1/notifications';

export const invalidateNotifications = (qc: QueryClient) =>
  qc.invalidateQueries({
    predicate: (q) =>
      typeof q.queryKey[0] === 'string' && (q.queryKey[0] as string).startsWith(NOTIFICATION_KEY_PREFIX),
  });

/** The caller's notifications, newest first; `unreadCount` ignores the filter (the bell badge). Polls every 30 s as a fallback to the stream. */
export function useNotifications(params: ListNotificationsParams = { limit: 20 }) {
  return useQuery({
    queryKey: getListNotificationsQueryKey(params),
    queryFn: ({ signal }) => listNotifications(params, undefined, signal),
    refetchInterval: 30_000,
  });
}
