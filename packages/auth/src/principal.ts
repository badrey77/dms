/**
 * The authenticated caller, identical whether it came from the BFF session cookie or a bearer token (D-08).
 * Groups, roles and permissions are filled from Phase 2; Phase 0 has the user only.
 */
export interface Principal {
  tenantId: string;
  userId: string;
  displayName: string;
  email: string | null;
  via: 'session' | 'bearer';
  groupIds: string[];
  roleIds: string[];
  permissions: string[];
  /** Only for session principals. */
  sessionId?: string;
}
