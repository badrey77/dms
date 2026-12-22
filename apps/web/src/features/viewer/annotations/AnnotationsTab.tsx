import { Banner, Button, Checkbox, Icon, Spinner } from '@dms/ui';
import { useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useAnnotationsApi } from './AnnotationsContext';
import { ANNOTATION_TYPES, TOOL_ICONS, annotationText, isApplied, isPending } from './model';

/**
 * Annotations tab (T6.40): every annotation of the version on screen as a keyboard-reachable list (the accessible
 * counterpart of the page overlay), with per-type Show toggles, and edit / delete where the server says `canEdit`.
 * Up and Down move between rows; Enter on a row selects the mark and scrolls the page to it.
 */
export function AnnotationsTab() {
  const { t } = useTranslation();
  const api = useAnnotationsApi();
  const list = useRef<HTMLUListElement>(null);
  if (!api) return null;

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = [...(list.current?.querySelectorAll<HTMLElement>('[data-annotation-row]') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    rows[Math.min(rows.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  };

  const hasRedactions = api.items.some((a) => a.type === 'redaction');

  return (
    <div className="flex flex-col gap-3 py-2" data-testid="annotations-tab">
      {api.readOnlyVersion && (
        <Banner tone="info" title={t('annotations.readOnlyTitle', { n: api.versionNo })}>
          {t('annotations.readOnlyVersion')}
        </Banner>
      )}
      {(api.canRedact || hasRedactions) && (
        <Banner tone="warning" title={t('annotations.redactionLater')}>
          {t('annotations.redactionLaterBody')}
        </Banner>
      )}

      <div role="group" aria-label={t('annotations.show')} className="flex flex-col gap-1">
        <span className="label-mono text-muted" aria-hidden="true">
          {t('annotations.show')}
        </span>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {ANNOTATION_TYPES.map((type) => (
            <Checkbox
              key={type}
              isSelected={!api.hidden.has(type)}
              onChange={() => api.toggleType(type)}
            >
              {t(`annotations.typesPlural.${type}`)}
            </Checkbox>
          ))}
        </div>
      </div>

      {api.isLoading ? (
        <Spinner label={t('annotations.loading')} />
      ) : api.loadFailed ? (
        <p className="m-0 text-danger text-sm">{t('annotations.loadFailed')}</p>
      ) : api.items.length === 0 ? (
        <p className="m-0 text-muted text-sm">{t('annotations.empty')}</p>
      ) : (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
        <ul
          ref={list}
          aria-label={t('annotations.list')}
          onKeyDown={onKeyDown}
          className="m-0 p-0 list-none flex flex-col border-t border-subtle"
        >
          {api.items.map((a) => {
            const type = t(`annotations.types.${a.type}`);
            const text = annotationText(a);
            const detail =
              a.type === 'redaction'
                ? t(`annotations.reasons.${text}`, { defaultValue: text })
                : text;
            const selected = api.selectedId === a.id;
            return (
              <li
                key={a.id}
                data-testid="annotation-row"
                data-type={a.type}
                className="flex items-start gap-1 py-2 border-b border-subtle"
              >
                <button
                  type="button"
                  data-annotation-row
                  aria-current={selected ? 'true' : undefined}
                  onClick={() => api.select(a.id, true)}
                  className={`flex-1 min-w-0 flex items-start gap-2 text-start p-1 rounded-control bg-transparent border-0 cursor-pointer text-ink hover:bg-hover ${selected ? 'bg-selected' : ''}`}
                >
                  <Icon
                    name={TOOL_ICONS[a.type === 'redaction' ? 'redaction' : a.type]}
                    className="mt-0.5 shrink-0"
                  />
                  <span className="flex flex-col min-w-0">
                    <span className="font-medium">
                      {type}
                      {isApplied(a) && <span className="ms-2 text-xs text-muted">{t('annotations.applied')}</span>}
                      {isPending(a) && (
                        <span className="ms-2 text-xs text-danger">{t('annotations.pending')}</span>
                      )}
                      {api.hidden.has(a.type) && (
                        <span className="ms-2 text-xs text-muted">{t('annotations.hidden')}</span>
                      )}
                    </span>
                    <span className="text-xs text-muted">
                      {t('annotations.pageBy', {
                        page: a.page,
                        author: a.author?.displayName ?? '—',
                      })}
                    </span>
                    {detail && (
                      <bdi dir="auto" className="text-sm text-fg break-words">
                        {detail}
                      </bdi>
                    )}
                  </span>
                </button>
                {a.canEdit && (
                  <span className="flex shrink-0">
                    <Button
                      variant="ghost"
                      className="px-2"
                      aria-label={t('annotations.editAria', { type, page: a.page })}
                      onPress={() => api.edit(a)}
                    >
                      <Icon name="pencil" />
                    </Button>
                    <Button
                      variant="ghost"
                      className="px-2"
                      aria-label={t('annotations.deleteAria', { type, page: a.page })}
                      onPress={() => api.remove(a)}
                    >
                      <Icon name="trash" />
                    </Button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
