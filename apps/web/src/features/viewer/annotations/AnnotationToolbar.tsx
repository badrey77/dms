import { pageTextQueryKey, type PageText } from '@dms/api-client';
import { Button, Icon, cx } from '@dms/ui';
import { boxAround, round } from '@dms/viewer-core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Toolbar } from 'react-aria-components';
import { useTranslation } from 'react-i18next';
import { useContentView } from '../redaction/RedactionContext';
import { RedactActions } from '../redaction/RedactActions';
import { StampSelect } from './AnnotationDialogs';
import { useAnnotationsApi } from './AnnotationsContext';
import { DEFAULT_SIZE, TOOL_ICONS, type Tool } from './model';
import { placementFor, readTextSelection, type TextSelection } from './selection';

export interface AnnotationToolbarProps {
  /** The page in view (target of "Add to page"). */
  page: number;
  /** The Text view is on screen: "Highlight selection" and "Add note" read the selection from its scroller. */
  showText: boolean;
  textRoot: () => HTMLElement | null;
}

/**
 * Second toolbar row of the viewer (T6.40, T6.41): Select / Highlight / Note / Stamp / Rectangle (ANNOTATE) and Redact
 * (REDACT), the stamp picker, "Highlight selection" and "Add note" for a selection in the Text view, and "Add to page
 * N", the keyboard way to place the active tool's mark (the drag and click of the page overlay need a pointer).
 * Tools the user lacks the right for are not shown; on an older version they are replaced by a read-only message.
 */
export function AnnotationToolbar({ page, showText, textRoot }: AnnotationToolbarProps) {
  const { t } = useTranslation();
  const api = useAnnotationsApi();
  const { contentKey } = useContentView();
  const qc = useQueryClient();
  const last = useRef<TextSelection | null>(null);
  const [hasSelection, setHasSelection] = useState(false);

  useEffect(() => {
    const onChange = () => {
      const sel = readTextSelection(textRoot());
      if (sel) {
        last.current = sel;
        setHasSelection(true);
      } else if (!window.getSelection() || window.getSelection()!.isCollapsed) {
        setHasSelection(false);
      }
    };
    document.addEventListener('selectionchange', onChange);
    return () => document.removeEventListener('selectionchange', onChange);
  }, [textRoot]);

  if (!api) return null;
  if (api.readOnlyVersion) {
    return (
      <p
        className="m-0 px-3 py-1.5 border-b border-subtle bg-surface text-sm text-fg"
        data-testid="annotations-readonly"
      >
        {t('annotations.readOnlyVersion')}
      </p>
    );
  }
  if (!api.canAnnotate && !api.canRedact) return null;

  const tools: Tool[] = [
    ...(api.canAnnotate
      ? (['select', 'highlight', 'note', 'stamp', 'rectangle'] as const)
      : (['select'] as const)),
    ...(api.canRedact ? (['redaction'] as const) : []),
  ];

  const fromSelection = (kind: 'highlight' | 'note') => {
    const sel = last.current;
    if (!sel) return;
    const text = qc.getQueryData<PageText>(
      pageTextQueryKey(api.documentId, api.versionNo, sel.page, contentKey),
    );
    const placement = text ? placementFor(sel, text) : null;
    if (!placement) {
      api.announce(t('annotations.noTextBoxes'));
      return;
    }
    api.place(kind, placement);
    window.getSelection()?.removeAllRanges();
    setHasSelection(false);
  };

  const addToPage = () => {
    if (api.tool === 'select') return;
    const def = DEFAULT_SIZE[api.tool];
    api.place(api.tool, { page, box: round(boxAround({ x: 0.5, y: 0.5 }, def.w, def.h)) });
  };

  return (
    <Toolbar
      aria-label={t('annotations.toolbar')}
      className="flex flex-wrap items-center gap-1 px-2 py-1 border-b border-subtle bg-surface"
      data-testid="annotation-toolbar"
    >
      {tools.map((tool) => (
        <Button
          key={tool}
          variant={api.tool === tool ? 'primary' : 'ghost'}
          aria-pressed={api.tool === tool}
          onPress={() => api.setTool(tool)}
          className={cx('px-2', api.tool === tool && 'ring-1 ring-ink')}
        >
          <Icon name={TOOL_ICONS[tool]} />
          {t(`annotations.tools.${tool}`)}
        </Button>
      ))}
      {api.tool === 'stamp' && api.stamps.length > 0 && (
        <span className="ml-1 inline-flex items-center gap-1 [&_label]:sr-only">
          <StampSelect
            stamps={api.stamps}
            value={api.stampId}
            onChange={api.setStampId}
            id="toolbar-stamp"
            label={t('annotations.stampPicker')}
          />
        </span>
      )}
      {api.tool !== 'select' && (
        <Button onPress={addToPage} className="ml-1">
          <Icon name="plus" />
          {t('annotations.addToPage', { page })}
        </Button>
      )}
      {api.canAnnotate && showText && (
        <>
          <span className="h-5 border-l border-subtle mx-1" aria-hidden="true" />
          <Button isDisabled={!hasSelection} onPress={() => fromSelection('highlight')}>
            <Icon name="highlighter" />
            {t('annotations.highlightSelection')}
          </Button>
          <Button isDisabled={!hasSelection} onPress={() => fromSelection('note')}>
            <Icon name="note" />
            {t('annotations.addNoteSelection')}
          </Button>
        </>
      )}
      <RedactActions />
    </Toolbar>
  );
}
