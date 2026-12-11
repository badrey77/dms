import type { ReactNode } from 'react';
import {
  FieldError,
  Label,
  Radio as RACRadio,
  RadioGroup as RACRadioGroup,
  type RadioGroupProps as RACRadioGroupProps,
  type RadioProps as RACRadioProps,
  Text,
  ToggleButton,
  ToggleButtonGroup,
  type Key,
  type ToggleButtonGroupProps,
  type ToggleButtonProps,
} from 'react-aria-components';
import { cx, withClass } from '../utils';

/* ---------------------------------------------------------------- RadioGroup */

export interface RadioGroupProps extends Omit<RACRadioGroupProps, 'children'> {
  label: string;
  description?: string;
  errorMessage?: string;
  children: ReactNode;
}

/**
 * Labelled radio group (arrow keys move and select, one tab stop). Used for settings with a few exclusive
 * options, e.g. Preferences → Density.
 */
export function RadioGroup({ label, description, errorMessage, children, className, orientation = 'vertical', ...props }: RadioGroupProps) {
  return (
    <RACRadioGroup {...props} orientation={orientation} className={withClass(className, 'flex flex-col gap-2')}>
      <Label className="text-sm font-semibold text-ink">{label}</Label>
      {description && (
        <Text slot="description" className="text-xs text-muted -mt-1">
          {description}
        </Text>
      )}
      <div className={cx('flex gap-x-6 gap-y-2', orientation === 'vertical' ? 'flex-col' : 'flex-row flex-wrap')}>{children}</div>
      <FieldError className="text-xs text-danger">{errorMessage}</FieldError>
    </RACRadioGroup>
  );
}

export interface RadioProps extends Omit<RACRadioProps, 'children'> {
  children: ReactNode;
  /** Secondary line under the label. */
  description?: ReactNode;
}

export function Radio({ children, description, className, ...props }: RadioProps) {
  return (
    <RACRadio {...props} className={withClass(className, 'group flex items-start gap-2 text-sm text-ink cursor-pointer min-h-6 outline-none')}>
      {({ isSelected, isFocusVisible, isDisabled }) => (
        <>
          <span
            aria-hidden="true"
            className={cx(
              'mt-0.5 inline-flex items-center justify-center w-4 h-4 shrink-0 rounded-full border-2 bg-surface',
              isSelected ? 'border-ink' : 'border-control',
              isFocusVisible && 'outline-2 outline-ink outline-offset-2',
              isDisabled && 'opacity-60',
            )}
          >
            {isSelected && <span className="block w-2 h-2 rounded-full bg-ink" />}
          </span>
          <span className="flex flex-col">
            <span>{children}</span>
            {description && <span className="text-xs text-muted">{description}</span>}
          </span>
        </>
      )}
    </RACRadio>
  );
}

/* ---------------------------------------------------------------- SegmentedControl */

export interface SegmentedControlProps<K extends Key> extends Omit<ToggleButtonGroupProps, 'selectionMode' | 'selectedKeys' | 'onSelectionChange' | 'children'> {
  /** Accessible name of the group, e.g. "View". */
  'aria-label': string;
  value: K;
  onChange: (value: K) => void;
  children: ReactNode;
}

/**
 * A row of mutually exclusive toggle buttons (ARIA radiogroup semantics, arrow keys between items), e.g. the
 * viewer's "View: Page | Text | Both". Exactly one item stays selected.
 */
export function SegmentedControl<K extends Key>({ value, onChange, children, className, ...props }: SegmentedControlProps<K>) {
  return (
    <ToggleButtonGroup
      {...props}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={[value]}
      onSelectionChange={(keys) => {
        const next = [...keys][0];
        if (next !== undefined && next !== value) onChange(next as K);
      }}
      className={withClass(className, 'inline-flex items-center rounded-control border border-control bg-surface p-0.5 gap-0.5')}
    >
      {children}
    </ToggleButtonGroup>
  );
}

export interface SegmentProps extends Omit<ToggleButtonProps, 'id'> {
  id: Key;
}

export function Segment({ className, ...props }: SegmentProps) {
  return (
    <ToggleButton
      {...props}
      className={withClass(className, ({ isSelected, isFocusVisible, isDisabled }) =>
        cx(
          'inline-flex items-center gap-1.5 px-2.5 min-w-6 rounded-[4px] text-sm cursor-pointer outline-none',
          'h-[calc(var(--control-h)-6px)]',
          isSelected ? 'bg-ink text-white font-medium' : 'text-ink hover:bg-hover',
          isFocusVisible && 'outline-2 outline-ink outline-offset-2',
          isDisabled && 'opacity-60 cursor-not-allowed',
        ),
      )}
    />
  );
}
