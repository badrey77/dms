import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { cleanupOpenApiDoc } from 'nestjs-zod';
import { z } from 'zod';
import { ProblemSchema } from '@dms/contracts';

/** OpenAPI 3.1 document of the API (D-12), derived from the Zod DTOs in @dms/contracts. */
export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('DMS API')
    .setDescription(
      [
        'Multi-tenant DMS API. The tenant is the Host (`<slug>.<domain>`). Versioned API under `/api/v1`;',
        'BFF auth under `/auth` (cookie `dms_sid`, CSRF header `X-CSRF-Token` = cookie `dms_csrf` on mutations);',
        'health under `/health`. Errors are RFC 9457 `application/problem+json` with a stable `code`.',
      ].join(' '),
    )
    .setVersion('0.1.0')
    .setOpenAPIVersion('3.1.0')
    .addCookieAuth('dms_sid', { type: 'apiKey', in: 'cookie', name: 'dms_sid' }, 'session')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'bearer')
    .addSecurityRequirements('session')
    .addSecurityRequirements('bearer')
    .build();
  const doc = SwaggerModule.createDocument(app, config, { operationIdFactory: (controller, method) => `${controller.replace(/Controller$/, '')}_${method}` });
  doc.components ??= {};
  doc.components.schemas ??= {};
  const raw = z.toJSONSchema(ProblemSchema, { target: 'draft-2020-12' }) as Record<string, unknown>;
  // A schema registered with an id comes back as {$defs: {Problem}, $ref}: inline it (no dangling #/$defs ref).
  const problem = ((raw.$defs as Record<string, Record<string, unknown>> | undefined)?.Problem ?? raw) as Record<string, unknown>;
  delete problem.$schema;
  delete problem.id;
  doc.components.schemas.Problem = problem;
  return sortKeys(cleanupOpenApiDoc(doc, { version: '3.1' }));
}

/** Stable key order so the committed file diffs cleanly. */
function sortKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortKeys) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    ) as T;
  }
  return value;
}
