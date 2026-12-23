import { applyDecorators } from '@nestjs/common';
import { ApiResponse, getSchemaPath } from '@nestjs/swagger';
import { ERROR_CODES, PROBLEM_CONTENT_TYPE } from '@dms/contracts';

const DESCRIPTIONS: Record<number, string> = {
  400: 'Invalid request (VALIDATION_FAILED)',
  401: 'Not authenticated (UNAUTHENTICATED)',
  403: 'Forbidden (ACL_DENIED, FORBIDDEN, CSRF_TOKEN_INVALID, TENANT_SUSPENDED)',
  404: 'Not found, or no READ_META right (NOT_FOUND, TENANT_NOT_FOUND)',
  409: 'Conflict (NAME_CONFLICT, DOCUMENT_LOCKED + `lock`, INVALID_TRANSITION, CONFLICT, LEGAL_HOLD_ACTIVE + `holds`, RECORD_FROZEN)',
  412: 'ETag mismatch (VERSION_CONFLICT)',
  422: 'Unprocessable (IDEMPOTENCY_KEY_REUSED; RECORD_RULE_FAILED; METADATA_INVALID with errors[] = {path, field, code, message})',
  428: 'If-Match required (PRECONDITION_REQUIRED)',
  501: 'Not implemented yet (NOT_IMPLEMENTED)',
};

/** Documents problem+json responses (schema `Problem`). */
export function ApiProblem(...statuses: number[]) {
  return applyDecorators(
    ...statuses.map((status) =>
      ApiResponse({
        status,
        description: DESCRIPTIONS[status] ?? 'Problem',
        content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: getSchemaPath('Problem') } } },
      }),
    ),
  );
}

export const KNOWN_ERROR_CODES = Object.keys(ERROR_CODES);
