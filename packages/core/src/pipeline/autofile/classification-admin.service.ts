import { Inject, Injectable } from '@nestjs/common';
import type { ClassificationCandidate, ExtractedValue, RuleTestRequest } from '@dms/contracts';
import { RequestContext } from '../../context/request-context.js';
import { PIPE_ACCESS_PORT, type PipeAccessPort } from '../../content/ports.js';
import { TenantDb } from '../../platform/database.js';
import { AppError } from '../../platform/errors.js';
import { AutoFileService } from './autofile.service.js';
import { documentFacts } from '../../repository/document-facts.js';

/**
 * Rules admin (T9.20): the templates with their classification rules and extraction hints (`admin.templates`) and a dry run of
 * classification and extraction on a document the caller can read. Nothing is written.
 */
@Injectable()
export class ClassificationAdminService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    @Inject(PIPE_ACCESS_PORT) private readonly access: PipeAccessPort,
    private readonly auto: AutoFileService,
  ) {}

  private async admin() {
    const principal = this.ctx.requirePrincipal();
    if (!(await this.access.hasPermission(principal, 'admin.templates'))) {
      throw new AppError('PERMISSION_REQUIRED', 'This needs the admin.templates permission', { permission: 'admin.templates' });
    }
    return principal;
  }

  async listRules() {
    await this.admin();
    return this.db.read(async (trx) => {
      const bundles = await this.auto.loadBundles(trx, { statuses: ['active', 'draft', 'retired'] });
      return {
        items: bundles.map((b) => ({ templateId: b.id, key: b.key, name: b.name, status: b.status, classificationRules: b.rules, extractionHints: b.rules || b.fields.some((f) => f.hints) ? b.hints : null })),
      };
    });
  }

  async test(req: RuleTestRequest): Promise<{
    documentId: string;
    candidates: ClassificationCandidate[];
    best: ClassificationCandidate | null;
    templateId: string | null;
    values: Record<string, ExtractedValue> | null;
  }> {
    const principal = await this.admin();
    const ref = await this.db.read((trx) => this.access.loadVersion(trx, principal.userId, req.documentId, 'readContent'));
    const pages = await this.auto.loadPages((fn) => this.db.read(fn), ref.versionId);
    const prep = await this.db.read(async (trx) => {
      const doc = await documentFacts(trx, req.documentId);
      const withRules = await this.auto.loadBundles(trx, { withRules: true });
      const chosen = req.templateId ? (await this.auto.loadBundles(trx, { id: req.templateId }))[0] : undefined;
      if (req.templateId && !chosen) throw new AppError('NOT_FOUND', 'Template not found');
      return { folderId: doc?.folderId ?? null, withRules, chosen };
    });
    const candidates = this.auto.classify(prep.withRules, { pages, folderId: prep.folderId, origin: null, barcodes: [] });
    const best = candidates[0] ?? null;
    let templateId: string | null = prep.chosen?.id ?? (best && best.confidence >= best.threshold ? best.templateId : null);
    let values: Record<string, ExtractedValue> | null = null;
    if (req.extract) {
      const bundle = prep.chosen ?? (templateId ? prep.withRules.find((b) => b.id === templateId) : undefined);
      if (bundle) {
        templateId = bundle.id;
        values = this.auto.extract(bundle, { pages, manifest: {}, barcodes: [] });
      }
    }
    return { documentId: req.documentId, candidates, best, templateId, values };
  }
}
