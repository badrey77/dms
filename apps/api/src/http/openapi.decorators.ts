import { applyDecorators } from '@nestjs/common';
import { ApiResponse, getSchemaPath } from '@nestjs/swagger';
import { ERROR_CODES, PROBLEM_CONTENT_TYPE } from '@dms/contracts';

const DESCRIPTIONS: Record<number, string> = {
  400: 'Invalid request (VALIDATION_FAILED)',
  401: 'Not authenticated (UNAUTHENTICATED)',
  403: 'Forbidden (FORBIDDEN, CSRF_TOKEN_INVALID, TENANT_SUSPENDED)',
  404: 'Not found (NOT_FOUND, TENANT_NOT_FOUND)',
  409: 'Conflict',
  412: 'ETag mismatch (VERSION_CONFLICT)',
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
