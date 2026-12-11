import { getMeWithAccess, meQueryKey, type MeWithAccess } from '@dms/api-client';
import { useQuery } from '@tanstack/react-query';

/**
 * The caller's roles and system permissions (`GET /me`, Phase 2). Used only to shape navigation: the server stays
 * authoritative and answers 403 on `/admin/*` for anyone else (UI plan 1.11).
 */
export function useAccess() {
  const me = useQuery<MeWithAccess>({ queryKey: meQueryKey, queryFn: ({ signal }) => getMeWithAccess(signal), staleTime: 60_000 });
  const permissions = new Set(me.data?.permissions ?? []);
  return {
    isLoading: me.isPending,
    roles: me.data?.roles ?? [],
    can: (permission: string) => permissions.has(permission),
  };
}
