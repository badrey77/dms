import { getGetPlatformTenantQueryKey, getListPlatformTenantsQueryKey, useUpdatePlatformTenant, type PlatformTenantDetail, type QuotaOverrides } from '@dms/api-client';
import { Banner, Button, TextField, useToast } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { MB } from '../lib/format';
import { problemMessage } from '../lib/problems';

interface Field {
  key: keyof QuotaOverrides;
  label: string;
  /** Divisor between the stored value and the one typed (bytes → MB). */
  unit?: number;
  hint?: string;
}

const FIELDS: Field[] = [
  { key: 'storageBytes', label: 'Storage (MB)', unit: MB },
  { key: 'maxFileBytes', label: 'Largest file (MB)', unit: MB },
  { key: 'users', label: 'Users' },
  { key: 'documents', label: 'Documents' },
  { key: 'ocrPagesPerMonth', label: 'OCR pages per month' },
  { key: 'filesPerBatch', label: 'Files per upload batch' },
  { key: 'ingestConcurrency', label: 'Parallel ingest jobs' },
  { key: 'apiRatePerMinute', label: 'API calls per minute' },
];

const shown = (v: number | null | undefined, unit = 1) => (v === null || v === undefined ? '' : String(Math.round((v / unit) * 100) / 100));

/** Quota overrides of one tenant: an empty field keeps the plan's value (shown as the placeholder). */
export function QuotaForm({ tenant }: { tenant: PlatformTenantDetail }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(FIELDS.map((f) => [f.key, shown(tenant.overrides[f.key] as number | null | undefined, f.unit)])),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useUpdatePlatformTenant({
    mutation: {
      onSuccess: async () => {
        await Promise.all([qc.invalidateQueries({ queryKey: getGetPlatformTenantQueryKey(tenant.id) }), qc.invalidateQueries({ queryKey: getListPlatformTenantsQueryKey() })]);
        toast({ tone: 'success', title: `Quota of ${tenant.name} saved` });
      },
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    const overrides: Record<string, number> = {};
    for (const f of FIELDS) {
      const raw = (values[f.key] ?? '').trim();
      if (!raw) continue;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) next[f.key] = 'Enter a positive number, or leave empty for the plan value.';
      else overrides[f.key] = Math.round(n * (f.unit ?? 1));
    }
    setErrors(next);
    if (Object.keys(next).length === 0) save.mutate({ id: tenant.id, data: { quotaOverrides: overrides as QuotaOverrides } });
  };

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {FIELDS.map((f) => {
          const eff = tenant.quota[f.key as keyof typeof tenant.quota] as number | null;
          return (
            <TextField
              key={f.key}
              label={f.label}
              inputMode="decimal"
              value={values[f.key] ?? ''}
              onChange={(v) => {
                setValues((x) => ({ ...x, [f.key]: v }));
                setErrors((x) => ({ ...x, [f.key]: '' }));
              }}
              placeholder={eff === null ? 'Unlimited' : shown(eff, f.unit)}
              description={f.key in tenant.overrides ? 'Overridden' : 'Plan value'}
              isInvalid={!!errors[f.key]}
              errorMessage={errors[f.key]}
            />
          );
        })}
      </div>
      {save.error && (
        <Banner tone="danger" role="alert">
          {problemMessage(save.error)}
        </Banner>
      )}
      <div>
        <Button type="submit" variant="primary" isPending={save.isPending}>
          Save quota
        </Button>
      </div>
    </form>
  );
}
