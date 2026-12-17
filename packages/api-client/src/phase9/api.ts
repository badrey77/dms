// Phase 9 adapter over the generated model (UI stream, T9.40-T9.43): review queue and workbench routes, the classification admin
// routes and the template rules save. Shapes come from the generated client; see docs/planning/phase9-interfaces.md and its UI section.
import type { ClassificationRules, Template, TemplateExtractionHints, TemplateFieldExtractionHints } from '../generated/model';
import { apiFetchWithHeaders } from '../http/fetcher';
import type { WithEtag } from '../phase1/api';

export {
  captureReviewValue,
  claimReviewItem,
  getGetReviewItemQueryKey,
  getListReviewItemsQueryKey,
  getReviewItem,
  listReviewItems,
  reclassifyReviewItem,
  rejectReviewItem,
  releaseReviewItem,
  saveReviewDraft,
  submitReviewItem,
} from '../generated/endpoints/review/review';
export {
  getListClassificationRulesQueryKey,
  listClassificationRules,
  testClassificationRules,
} from '../generated/endpoints/admin/admin';

/** Review lease length (`REVIEW_LEASE_MINUTES`); renewed by every action, or by claiming again. */
export const REVIEW_LEASE_MINUTES = 15;

const tpl = (id: string) => `/api/v1/templates/${encodeURIComponent(id)}`;
const ifMatch = (etag: string | null | undefined): Record<string, string> => (etag ? { 'If-Match': etag } : {});

async function call(config: Parameters<typeof apiFetchWithHeaders>[0]): Promise<WithEtag<Template>> {
  const { data, headers } = await apiFetchWithHeaders<Template>(config);
  return { data: data as Template, etag: headers.get('ETag') };
}

/** `GET /templates/{id}` as the wire `Template` (classification rules and hints included) + ETag. */
export const loadWireTemplate = (id: string, signal?: AbortSignal) => call({ url: tpl(id), method: 'GET', signal });
export const wireTemplateQueryKey = (id: string) => ['/api/v1/templates', id, 'wire'] as const;

export interface AutofileRulesInput {
  classificationRules: ClassificationRules | null;
  extractionHints: TemplateExtractionHints | null;
  /** Field id → hints, only the fields whose hints changed. */
  fieldHints: Record<string, TemplateFieldExtractionHints>;
}

/**
 * Saves the auto-filing configuration of a template: `PATCH /templates/{id}` (rules and template hints) then
 * `PATCH /templates/{id}/fields/{fieldId}` per changed field, each with the ETag of the previous answer. 400 carries `errors[].path`
 * (`classificationRules.keywords.0.pattern`, `fields.2.extractionHints.regex.pattern` for the field calls).
 */
export async function saveAutofileRules(template: Template, etag: string | null, input: AutofileRulesInput): Promise<WithEtag<Template>> {
  let state: WithEtag<Template> = { data: template, etag };
  state = await call({
    url: tpl(template.id),
    method: 'PATCH',
    headers: ifMatch(state.etag),
    data: { classificationRules: input.classificationRules, extractionHints: input.extractionHints },
  });
  for (const [fieldId, extractionHints] of Object.entries(input.fieldHints)) {
    const index = template.fields.findIndex((f) => f.id === fieldId);
    try {
      state = await call({
        url: `${tpl(template.id)}/fields/${encodeURIComponent(fieldId)}`,
        method: 'PATCH',
        headers: ifMatch(state.etag),
        data: { extractionHints },
      });
    } catch (e) {
      const err = e as { problem?: { errors?: Array<{ path: string }> } };
      if (err.problem && Array.isArray(err.problem.errors)) {
        err.problem.errors = err.problem.errors.map((x) => ({ ...x, path: x.path.startsWith('fields.') ? x.path : `fields.${index}.${x.path}` }));
      }
      throw e;
    }
  }
  return state;
}
