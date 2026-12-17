import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { IMAGING_CONTRACT } from './imaging.js';

/**
 * Drift guard between the Zod sidecar contract and the committed JSON Schemas of services/imaging (the
 * Pydantic side is checked against the same files by `dms_imaging.schema_drift`). Compares the structure that
 * matters on the wire: property names, required properties, enums, constants and patterns, recursively.
 */
const SCHEMA_DIR = fileURLToPath(
  new URL('../../../../services/imaging/src/dms_imaging/schemas/', import.meta.url),
);

type Json = Record<string, unknown>;

function deref(node: Json, root: Json): Json {
  const ref = node.$ref as string | undefined;
  if (!ref) return node;
  const name = ref.split('/').pop()!;
  return deref(((root.$defs ?? root.definitions) as Record<string, Json>)[name]!, root);
}

/** Drops `null` branches (Pydantic `X | None`, Zod `.nullable()`), so both shapes compare equal. */
function nonNull(node: Json, root: Json): Json {
  const n = deref(node, root);
  const anyOf = n.anyOf as Json[] | undefined;
  if (anyOf) {
    const rest = anyOf.filter((b) => b.type !== 'null');
    if (rest.length === 1) return nonNull(rest[0]!, root);
  }
  if (Array.isArray(n.type)) {
    const rest = (n.type as string[]).filter((t) => t !== 'null');
    if (rest.length === 1) return { ...n, type: rest[0] };
  }
  return n;
}

function shape(node: Json, root: Json): unknown {
  const n = nonNull(node, root);
  if (n.properties) {
    const props = n.properties as Record<string, Json>;
    return {
      required: [...((n.required as string[]) ?? [])].sort(),
      properties: Object.fromEntries(
        Object.keys(props)
          .sort()
          .map((k) => [k, shape(props[k]!, root)]),
      ),
    };
  }
  if (n.items) return { items: shape(n.items as Json, root) };
  const enumValues =
    (n.enum as unknown[] | undefined) ?? (n.const !== undefined ? [n.const] : undefined);
  return {
    type: n.type ?? null,
    enum: enumValues ? [...enumValues].sort() : null,
    // JS regex sources escape '/', Python ones do not.
    pattern: typeof n.pattern === 'string' ? n.pattern.replaceAll('\\/', '/') : null,
  };
}

/** Pydantic marks fields with defaults as optional; Zod's input schema does too. */
function zodInputSchema(schema: z.ZodType): Json {
  return z.toJSONSchema(schema, { io: 'input', target: 'draft-2020-12' }) as Json;
}

describe('imaging sidecar contract', () => {
  for (const [stem, schema] of Object.entries(IMAGING_CONTRACT)) {
    it(`${stem} matches the committed JSON Schema`, () => {
      const committed = JSON.parse(
        readFileSync(`${SCHEMA_DIR}${stem}.schema.json`, 'utf8'),
      ) as Json;
      const zod = zodInputSchema(schema);
      expect(shape(zod, zod)).toEqual(shape(committed, committed));
    });
  }
});
