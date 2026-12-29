import {
  isApiError,
  loadWireTemplate,
  saveAutofileRules,
  searchDocumentsByName,
  testClassificationRules,
  wireTemplateQueryKey,
  type RuleTestResult,
  type Template,
  type TemplateField,
} from '@dms/api-client';
import { Banner, Button, Checkbox, Dialog, Icon, Link, Option, Select, Spinner, StatusPill, TextField, useToast } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage, NotFoundPage } from '../errors/ErrorPages';
import { FolderPicker } from '../files/FolderPicker';
import {
  ANCHOR_POSITIONS,
  ORIGINS,
  emptyBarcode,
  emptyKeyword,
  emptySource,
  errorsByPath,
  hintsFromField,
  hintsToWire,
  rulesFromTemplate,
  rulesToWire,
  type FieldHintsDraft,
  type RulesDraft,
} from './autofileModel';
import { templateHref } from './AdminTemplatesPage';
import { intlLocale } from '../../app/i18n';

const ChoiceSelect = ({ label, value, onChange, items }: { label: string; value: string; onChange: (v: string) => void; items: Array<{ id: string; label: string }> }) => (
  <Select label={label} selectedKey={value} onSelectionChange={(k) => onChange(String(k))} items={items}>
    {(o) => <Option id={o.id}>{o.label}</Option>}
  </Select>
);

/** Admin > Templates > Auto-filing (T9.43, `admin.templates`): classification rules, extraction hints, and a test against a document. */
export function TemplateRulesPage() {
  const { templateId = '' } = useParams();
  const { t } = useTranslation();
  const access = useAccess();
  const allowed = access.can('admin.templates');
  const q = useQuery({ queryKey: wireTemplateQueryKey(templateId), queryFn: ({ signal }) => loadWireTemplate(templateId, signal), enabled: allowed || access.isLoading });
  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  if (q.isPending) return <Spinner label={t('app.loading')} />;
  if (q.error) return isApiError(q.error) && q.error.status === 404 ? <NotFoundPage /> : <Banner tone="danger">{problemMessage(q.error, t)}</Banner>;
  return <RulesEditor template={q.data.data} etag={q.data.etag} />;
}

function RulesEditor({ template, etag }: { template: Template; etag: string | null }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const fields = useMemo(() => [...template.fields].filter((f) => !f.retired).sort((a, b) => a.position - b.position), [template.fields]);
  const [rules, setRules] = useState<RulesDraft>(() => rulesFromTemplate(template));
  const [hints, setHints] = useState<Record<string, FieldHintsDraft>>(() => Object.fromEntries(fields.map((f) => [f.id, hintsFromField(f.extractionHints ?? undefined)])));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [general, setGeneral] = useState<string | null>(null);
  const [folderFor, setFolderFor] = useState<number | null>(null);
  const [version, setVersion] = useState({ template, etag });

  const err = (path: string) => errors[path];
  const setRule = <K extends keyof RulesDraft>(k: K, v: RulesDraft[K]) => setRules((r) => ({ ...r, [k]: v }));
  const setHint = (id: string, patch: Partial<FieldHintsDraft>) => setHints((h) => ({ ...h, [id]: { ...h[id]!, ...patch } }));

  const save = useMutation({
    mutationFn: async () => {
      const wire = rulesToWire(rules);
      const changed: Record<string, ReturnType<typeof hintsToWire>> = {};
      for (const f of fields) {
        const next = hintsToWire(hints[f.id]!);
        const prev = hintsToWire(hintsFromField(version.template.fields.find((x) => x.id === f.id)?.extractionHints ?? undefined));
        if (JSON.stringify(next) !== JSON.stringify(prev)) changed[f.id] = next;
      }
      return saveAutofileRules(version.template, version.etag, { ...wire, fieldHints: changed });
    },
    onSuccess: (r) => {
      setErrors({});
      setGeneral(null);
      setVersion({ template: r.data, etag: r.etag });
      qc.setQueryData(wireTemplateQueryKey(template.id), r);
      void qc.invalidateQueries({ queryKey: ['/api/v1/templates'] });
      toast({ tone: 'success', title: t('rules.saved') });
    },
    onError: (e) => {
      if (isApiError(e) && e.status === 400) {
        const byPath = errorsByPath(e.problem.errors as Array<{ path: string; message: string }> | undefined);
        setErrors(byPath);
        // Field-call errors are re-pathed to the field's index (`fields.<i>.extractionHints...`).
        setGeneral(Object.keys(byPath).length ? t('rules.fixErrors', { count: Object.keys(byPath).length }) : problemMessage(e, t));
      } else if (isApiError(e) && e.status === 412) setGeneral(t('rules.conflict'));
      else setGeneral(problemMessage(e, t));
    },
  });

  const pctItems = [{ id: '', label: t('rules.dateOrderAuto') }, ...(['dmy', 'mdy', 'ymd'] as const).map((id) => ({ id: id as string, label: t(`rules.dateOrder.${id}`) }))];
  const positionItems = ANCHOR_POSITIONS.map((id) => ({ id: id as string, label: t(`rules.position.${id}`) }));
  const kindItems = (['keyword', 'regex'] as const).map((id) => ({ id: id as string, label: t(`rules.kind.${id}`) }));

  return (
    <div className="flex flex-col gap-5 max-w-5xl">
      <PageHeader
        title={t('rules.title', { name: template.name })}
        before={
          <Link href={templateHref(template.id)} className="text-sm w-fit">
            <Icon name="arrow-left" size={14} /> {t('rules.backToTemplate')}
          </Link>
        }
        actions={
          <Button variant="primary" isPending={save.isPending} onPress={() => save.mutate()}>
            {t('rules.save')}
          </Button>
        }
      />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('rules.intro')}</p>
      <p className="m-0 text-sm text-muted max-w-3xl">{t('rules.arabicHelp')}</p>
      {general && (
        <Banner tone="danger" role="alert">
          {general}
        </Banner>
      )}

      <section aria-labelledby="rules-classification" className="flex flex-col gap-3 bg-surface border border-subtle rounded-card p-4">
        <h2 id="rules-classification" className="m-0 text-base font-semibold text-ink">
          {t('rules.classification')}
        </h2>
        <div className="flex flex-wrap gap-3">
          <TextField label={t('rules.threshold')} description={t('rules.thresholdHelp')} value={rules.threshold} onChange={(v) => setRule('threshold', v)} errorMessage={err('classificationRules.threshold')} isInvalid={!!err('classificationRules.threshold')} className="w-48" />
          <TextField label={t('rules.target')} description={t('rules.targetHelp')} value={rules.target} onChange={(v) => setRule('target', v)} errorMessage={err('classificationRules.target')} isInvalid={!!err('classificationRules.target')} className="w-48" />
        </div>

        <h3 className="m-0 mt-2 text-sm font-semibold text-ink">{t('rules.keywords')}</h3>
        {rules.keywords.map((k, i) => (
          <div key={i} className="flex flex-wrap items-end gap-2" role="group" aria-label={t('rules.keywordN', { n: i + 1 })}>
            <TextField
              label={t('rules.pattern')}
              value={k.pattern}
              onChange={(v) => setRule('keywords', rules.keywords.map((x, j) => (j === i ? { ...x, pattern: v } : x)))}
              errorMessage={err(`classificationRules.keywords.${i}.pattern`)}
              isInvalid={!!err(`classificationRules.keywords.${i}.pattern`)}
              className="w-64"
            />
            <ChoiceSelect label={t('rules.kindLabel')} value={k.kind} items={kindItems} onChange={(v) => setRule('keywords', rules.keywords.map((x, j) => (j === i ? { ...x, kind: v as 'keyword' | 'regex' } : x)))} />
            <TextField label={t('rules.weight')} value={k.weight} onChange={(v) => setRule('keywords', rules.keywords.map((x, j) => (j === i ? { ...x, weight: v } : x)))} errorMessage={err(`classificationRules.keywords.${i}.weight`)} isInvalid={!!err(`classificationRules.keywords.${i}.weight`)} className="w-24" />
            <TextField label={t('rules.pages')} description={t('rules.pagesHelp')} value={k.pages} onChange={(v) => setRule('keywords', rules.keywords.map((x, j) => (j === i ? { ...x, pages: v } : x)))} className="w-32" />
            <Button aria-label={t('rules.removeKeyword', { n: i + 1 })} onPress={() => setRule('keywords', rules.keywords.filter((_, j) => j !== i))}>
              <Icon name="trash" />
            </Button>
          </div>
        ))}
        <Button className="w-fit" onPress={() => setRule('keywords', [...rules.keywords, emptyKeyword()])}>
          <Icon name="plus" />
          {t('rules.addKeyword')}
        </Button>

        <h3 className="m-0 mt-2 text-sm font-semibold text-ink">{t('rules.sources')}</h3>
        <p className="m-0 text-xs text-muted">{t('rules.sourcesHelp')}</p>
        {rules.sources.map((s, i) => (
          <div key={i} className="flex flex-wrap items-end gap-2" role="group" aria-label={t('rules.sourceN', { n: i + 1 })}>
            <ChoiceSelect
              label={t('rules.sourceBy')}
              value={s.by}
              items={[
                { id: 'folder', label: t('rules.byFolder') },
                { id: 'origin', label: t('rules.byOrigin') },
              ]}
              onChange={(v) => setRule('sources', rules.sources.map((x, j) => (j === i ? { ...x, by: v as 'folder' | 'origin' } : x)))}
            />
            {s.by === 'folder' ? (
              <div className="flex flex-col gap-1">
                <span className="text-sm font-medium text-ink">{t('rules.folder')}</span>
                <Button onPress={() => setFolderFor(i)}>
                  <Icon name="folder" />
                  {s.folderName || s.folderId || t('rules.chooseFolder')}
                </Button>
                {err(`classificationRules.sources.${i}`) && <span className="text-xs text-danger">{err(`classificationRules.sources.${i}`)}</span>}
              </div>
            ) : (
              <ChoiceSelect label={t('rules.origin')} value={s.origin} items={ORIGINS.map((id) => ({ id: id as string, label: t(`rules.origins.${id}`) }))} onChange={(v) => setRule('sources', rules.sources.map((x, j) => (j === i ? { ...x, origin: v } : x)))} />
            )}
            <TextField label={t('rules.confidence')} value={s.confidence} onChange={(v) => setRule('sources', rules.sources.map((x, j) => (j === i ? { ...x, confidence: v } : x)))} className="w-24" />
            <Button aria-label={t('rules.removeSource', { n: i + 1 })} onPress={() => setRule('sources', rules.sources.filter((_, j) => j !== i))}>
              <Icon name="trash" />
            </Button>
          </div>
        ))}
        <Button className="w-fit" onPress={() => setRule('sources', [...rules.sources, emptySource()])}>
          <Icon name="plus" />
          {t('rules.addSource')}
        </Button>

        <h3 className="m-0 mt-2 text-sm font-semibold text-ink flex items-center gap-2">
          {t('rules.barcodes')}
          <StatusPill tone="neutral" className="normal-case">
            {t('rules.notAvailable')}
          </StatusPill>
        </h3>
        <p className="m-0 text-xs text-muted">{t('rules.barcodesHelp')}</p>
        {rules.barcodes.map((b, i) => (
          <div key={i} className="flex flex-wrap items-end gap-2" role="group" aria-label={t('rules.barcodeN', { n: i + 1 })}>
            <TextField label={t('rules.pattern')} value={b.pattern} onChange={(v) => setRule('barcodes', rules.barcodes.map((x, j) => (j === i ? { ...x, pattern: v } : x)))} errorMessage={err(`classificationRules.barcodes.${i}.pattern`)} isInvalid={!!err(`classificationRules.barcodes.${i}.pattern`)} className="w-64" />
            <TextField label={t('rules.confidence')} value={b.confidence} onChange={(v) => setRule('barcodes', rules.barcodes.map((x, j) => (j === i ? { ...x, confidence: v } : x)))} className="w-24" />
            <Button aria-label={t('rules.removeBarcode', { n: i + 1 })} onPress={() => setRule('barcodes', rules.barcodes.filter((_, j) => j !== i))}>
              <Icon name="trash" />
            </Button>
          </div>
        ))}
        <Button className="w-fit" onPress={() => setRule('barcodes', [...rules.barcodes, emptyBarcode()])}>
          <Icon name="plus" />
          {t('rules.addBarcode')}
        </Button>
      </section>

      <section aria-labelledby="rules-extraction" className="flex flex-col gap-3 bg-surface border border-subtle rounded-card p-4">
        <h2 id="rules-extraction" className="m-0 text-base font-semibold text-ink">
          {t('rules.extraction')}
        </h2>
        <TextField label={t('rules.minConfidence')} description={t('rules.minConfidenceHelp')} value={rules.minConfidence} onChange={(v) => setRule('minConfidence', v)} errorMessage={err('extractionHints.minConfidence')} isInvalid={!!err('extractionHints.minConfidence')} className="w-48" />
        <fieldset className="m-0 p-0 border-0 flex flex-col gap-1">
          <legend className="text-sm font-medium text-ink">{t('rules.duplicateKey')}</legend>
          <p className="m-0 text-xs text-muted">{t('rules.duplicateKeyHelp')}</p>
          <div className="flex flex-wrap gap-3">
            {fields.map((f) => (
              <Checkbox key={f.id} isSelected={rules.duplicateKey.includes(f.key)} onChange={(on) => setRule('duplicateKey', on ? [...rules.duplicateKey, f.key] : rules.duplicateKey.filter((k) => k !== f.key))}>
                {f.label}
              </Checkbox>
            ))}
          </div>
          {err('extractionHints.duplicateKey') && <span className="text-xs text-danger">{err('extractionHints.duplicateKey')}</span>}
        </fieldset>

        <h3 className="m-0 mt-2 text-sm font-semibold text-ink">{t('rules.fieldHints')}</h3>
        {fields.map((f, idx) => (
          <FieldHints key={f.id} field={f} index={idx} draft={hints[f.id]!} onChange={(p) => setHint(f.id, p)} err={err} positionItems={positionItems} dateItems={pctItems} />
        ))}
      </section>

      <TestSection template={template} />

      {folderFor !== null && (
        <Dialog title={t('rules.chooseFolder')} isOpen onOpenChange={(o) => !o && setFolderFor(null)} size="md">
          <FolderPicker
            label={t('rules.folder')}
            selected={rules.sources[folderFor]?.folderId || null}
            onSelect={(f) => {
              setRule('sources', rules.sources.map((x, j) => (j === folderFor ? { ...x, folderId: f.id, folderName: f.name } : x)));
              setFolderFor(null);
            }}
          />
        </Dialog>
      )}
    </div>
  );
}

function FieldHints({
  field,
  index,
  draft,
  onChange,
  err,
  positionItems,
  dateItems,
}: {
  field: TemplateField;
  index: number;
  draft: FieldHintsDraft;
  onChange: (p: Partial<FieldHintsDraft>) => void;
  err: (path: string) => string | undefined;
  positionItems: Array<{ id: string; label: string }>;
  dateItems: Array<{ id: string; label: string }>;
}) {
  const { t } = useTranslation();
  const p = (sub: string) => `fields.${index}.extractionHints.${sub}`;
  const tf = (label: string, key: keyof FieldHintsDraft, path: string, width = 'w-40', description?: string) => (
    <TextField label={label} description={description} value={String(draft[key])} onChange={(v) => onChange({ [key]: v })} errorMessage={err(p(path))} isInvalid={!!err(p(path))} className={width} />
  );
  return (
    <details className="border border-subtle rounded-card p-3" data-testid={`hints-${field.key}`}>
      <summary className="cursor-pointer font-medium text-ink">
        {field.label} <span dir="ltr" className="text-xs text-muted font-mono">{field.key}</span>
      </summary>
      <div className="flex flex-col gap-3 mt-3">
        {tf(t('rules.manifestKey'), 'manifestKey', 'manifestKey', 'w-64', t('rules.manifestKeyHelp'))}
        <fieldset className="m-0 p-0 border-0 flex flex-col gap-2">
          <legend className="text-sm font-medium text-ink">{t('rules.anchor')}</legend>
          <div className="flex flex-wrap items-end gap-2">
            {tf(t('rules.anchorText'), 'anchorText', 'anchor.text', 'w-56', t('rules.anchorTextHelp'))}
            <Checkbox isSelected={draft.anchorRegex} onChange={(v) => onChange({ anchorRegex: v })}>
              {t('rules.anchorRegex')}
            </Checkbox>
            <ChoiceSelect label={t('rules.positionLabel')} value={draft.anchorPosition} items={positionItems} onChange={(v) => onChange({ anchorPosition: v as FieldHintsDraft['anchorPosition'] })} />
            {tf(t('rules.maxWords'), 'anchorMaxWords', 'anchor.maxWords', 'w-24')}
            {tf(t('rules.page'), 'anchorPage', 'anchor.page', 'w-20')}
          </div>
        </fieldset>
        <fieldset className="m-0 p-0 border-0 flex flex-col gap-2">
          <legend className="text-sm font-medium text-ink">{t('rules.zone')}</legend>
          <Checkbox isSelected={draft.zoneOn} onChange={(v) => onChange({ zoneOn: v })}>
            {t('rules.zoneOn')}
          </Checkbox>
          {draft.zoneOn && (
            <div className="flex flex-wrap items-end gap-2">
              {tf(t('rules.page'), 'zonePage', 'zone.page', 'w-20')}
              {tf('x', 'zoneX', 'zone.x', 'w-24')}
              {tf('y', 'zoneY', 'zone.y', 'w-24')}
              {tf('w', 'zoneW', 'zone.w', 'w-24')}
              {tf('h', 'zoneH', 'zone.h', 'w-24')}
              <span className="text-xs text-muted">{t('rules.zoneHelp')}</span>
            </div>
          )}
        </fieldset>
        <fieldset className="m-0 p-0 border-0 flex flex-col gap-2">
          <legend className="text-sm font-medium text-ink">{t('rules.regex')}</legend>
          <div className="flex flex-wrap items-end gap-2">
            {tf(t('rules.pattern'), 'regexPattern', 'regex.pattern', 'w-64')}
            {tf(t('rules.group'), 'regexGroup', 'regex.group', 'w-24')}
            {tf(t('rules.page'), 'regexPage', 'regex.page', 'w-20')}
          </div>
        </fieldset>
        <fieldset className="m-0 p-0 border-0 flex flex-col gap-2" disabled>
          <legend className="text-sm font-medium text-ink flex items-center gap-2">
            {t('rules.barcode')}
            <StatusPill tone="neutral" className="normal-case">
              {t('rules.notAvailable')}
            </StatusPill>
          </legend>
          <div className="flex flex-wrap items-end gap-2 opacity-70">
            {tf(t('rules.pattern'), 'barcodePattern', 'barcode.pattern', 'w-64')}
            {tf(t('rules.group'), 'barcodeGroup', 'barcode.group', 'w-24')}
          </div>
        </fieldset>
        <div className="flex flex-wrap items-end gap-2">
          {tf(t('rules.ruleConfidence'), 'confidence', 'confidence', 'w-32')}
          <ChoiceSelect label={t('rules.dateOrderLabel')} value={draft.dateOrder} items={dateItems} onChange={(v) => onChange({ dateOrder: v as FieldHintsDraft['dateOrder'] })} />
          {tf(t('rules.currency'), 'currency', 'currency', 'w-24')}
        </div>
      </div>
    </details>
  );
}

function TestSection({ template }: { template: Template }) {
  const { t, i18n } = useTranslation();
  const [query, setQuery] = useState('');
  const [doc, setDoc] = useState<{ id: string; name: string } | null>(null);
  const hits = useQuery({ queryKey: ['rules-test-docs', query], queryFn: ({ signal }) => searchDocumentsByName(query, signal), enabled: query.trim().length >= 2 });
  const [result, setResult] = useState<RuleTestResult | null>(null);
  const run = useMutation({
    mutationFn: () => testClassificationRules({ documentId: doc!.id, templateId: template.id, extract: true }),
    onSuccess: setResult,
  });
  const pct = new Intl.NumberFormat(intlLocale(i18n.language), { style: 'percent', maximumFractionDigits: 0 });
  return (
    <section aria-labelledby="rules-test" className="flex flex-col gap-3 bg-surface border border-subtle rounded-card p-4">
      <h2 id="rules-test" className="m-0 text-base font-semibold text-ink">
        {t('rules.test')}
      </h2>
      <p className="m-0 text-sm text-fg">{t('rules.testHelp')}</p>
      <TextField label={t('rules.testSearch')} value={query} onChange={setQuery} className="w-72" />
      {hits.data && hits.data.items.length > 0 && (
        <ul className="m-0 p-0 list-none flex flex-wrap gap-2" aria-label={t('rules.testResults')}>
          {hits.data.items.map((d) => (
            <li key={d.id}>
              <Button aria-pressed={doc?.id === d.id} className={doc?.id === d.id ? 'bg-selected border-ink' : undefined} onPress={() => setDoc({ id: d.id, name: d.name })}>
                <bdi>{d.name}</bdi>
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-3">
        <Button variant="primary" isDisabled={!doc} isPending={run.isPending} onPress={() => run.mutate()}>
          {doc ? t('rules.runTest', { name: doc.name }) : t('rules.runTestNone')}
        </Button>
        {run.error && <span className="text-sm text-danger">{problemMessage(run.error, t)}</span>}
      </div>
      {result && (
        <div className="flex flex-col gap-2" aria-live="polite" data-testid="rules-test-result">
          <p className="m-0 font-medium text-ink">{result.best ? t('rules.testBest', { name: result.best.name, percent: pct.format(result.best.confidence) }) : t('rules.testNone')}</p>
          <table className="text-sm border-collapse">
            <thead>
              <tr className="text-start text-muted">
                <th scope="col" className="pe-4 py-1 font-medium">{t('rules.testTemplate')}</th>
                <th scope="col" className="pe-4 py-1 font-medium">{t('rules.testConfidence')}</th>
                <th scope="col" className="pe-4 py-1 font-medium">{t('rules.threshold')}</th>
                <th scope="col" className="py-1 font-medium">{t('rules.testMatches')}</th>
              </tr>
            </thead>
            <tbody>
              {result.candidates.map((c) => (
                <tr key={c.templateId} className="border-t border-subtle">
                  <th scope="row" className="pe-4 py-1 text-start font-medium text-ink"><bdi>{c.name}</bdi></th>
                  <td className="pe-4 py-1">{pct.format(c.confidence)}</td>
                  <td className="pe-4 py-1">{pct.format(c.threshold)}</td>
                  <td className="py-1"><bdi>{c.matches.map((m) => m.rule).join(', ') || '–'}</bdi></td>
                </tr>
              ))}
            </tbody>
          </table>
          {result.values && (
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              {Object.entries(result.values as Record<string, { value: unknown; confidence: number }>).map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-muted">{template.fields.find((f) => f.key === k)?.label ?? k}</dt>
                  <dd className="m-0"><bdi>{typeof v.value === 'object' ? JSON.stringify(v.value) : String(v.value ?? '')}</bdi> <span className="text-muted">{pct.format(v.confidence)}</span></dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      )}
    </section>
  );
}
