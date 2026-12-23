import type { ReactNode, Ref } from 'react';
import {
  Button as RACButton,
  ComboBox as RACComboBox,
  type ComboBoxProps as RACComboBoxProps,
  FieldError,
  Input,
  type Key,
  Label,
  ListBox,
  ListBoxItem,
  type ListBoxItemProps,
  Popover,
  Select as RACSelect,
  type SelectProps as RACSelectProps,
  SelectValue,
  Text,
} from 'react-aria-components';
import { cx, withClass } from '../utils';
import { Icon } from './Icon';

const fieldLabel = 'text-sm font-medium text-ink';
const control =
  'h-control px-2 rounded-control border bg-surface text-ink text-sm border-control ' +
  'data-[invalid]:border-danger data-[invalid]:border-2 data-[disabled]:opacity-60';

/** Option of a Select or ComboBox list. */
export function Option(props: ListBoxItemProps) {
  const textValue = props.textValue ?? (typeof props.children === 'string' ? props.children : undefined);
  return (
    <ListBoxItem
      {...props}
      textValue={textValue}
      className={withClass(props.className, ({ isFocused, isSelected, isDisabled }) =>
        cx(
          'flex items-center gap-2 px-3 min-h-8 rounded-control text-sm text-ink cursor-pointer outline-none',
          isFocused && 'bg-selected',
          isSelected && 'font-semibold',
          isDisabled && 'opacity-60 cursor-not-allowed',
        ),
      )}
    />
  );
}

/* ---------------------------------------------------------------- Select */

export interface SelectProps<T extends object> extends Omit<RACSelectProps<T>, 'children'> {
  label: string;
  /** Hides the label visually (still the accessible name), e.g. inside a table header. */
  hideLabel?: boolean;
  description?: string;
  errorMessage?: string;
  children: ReactNode | ((item: T) => ReactNode);
  items?: Iterable<T>;
}

/** Labelled single-choice list (React Aria Select): keyboard, typeahead, announced selection. */
export function Select<T extends object>({ label, hideLabel, description, errorMessage, children, items, className, ...props }: SelectProps<T>) {
  return (
    <RACSelect {...props} className={withClass(className, 'flex flex-col gap-1')}>
      <Label className={cx(fieldLabel, hideLabel && 'sr-only')}>{label}</Label>
      <RACButton className={cx(control, 'inline-flex items-center justify-between gap-2 cursor-pointer min-w-32')}>
        <SelectValue className="truncate data-[placeholder]:text-muted" />
        <Icon name="chevron-down" size={14} />
      </RACButton>
      {description && (
        <Text slot="description" className="text-xs text-muted">
          {description}
        </Text>
      )}
      <FieldError className="text-xs text-danger">{errorMessage}</FieldError>
      <Popover className="signature bg-surface min-w-(--trigger-width) p-1 animate-fade-in outline-none">
        <ListBox items={items} className="outline-none max-h-72 overflow-auto">
          {children}
        </ListBox>
      </Popover>
    </RACSelect>
  );
}

/* ---------------------------------------------------------------- ComboBox */

export interface ComboBoxProps<T extends object> extends Omit<RACComboBoxProps<T>, 'children'> {
  label: string;
  description?: string;
  errorMessage?: string;
  placeholder?: string;
  children: ReactNode | ((item: T) => ReactNode);
  /** Shown in the popover when there are no items (e.g. "No matches"). */
  emptyText?: string;
  /** Hides the label visually (still the accessible name), e.g. the top bar's search box. */
  hideLabel?: boolean;
  /** Leaves out the chevron button (a pure autocomplete, e.g. search suggestions). */
  hideButton?: boolean;
  /** Ref of the text input (e.g. to focus it from a keyboard shortcut). */
  inputRef?: Ref<HTMLInputElement>;
  /** `aria-keyshortcuts` of the input. */
  keyShortcuts?: string;
  /** Extra classes of the input. */
  inputClassName?: string;
}

/**
 * Labelled autocomplete (React Aria ComboBox). With `items` + `inputValue` / `onInputChange` it drives async
 * search (e.g. the principal picker); arrow keys, Enter and Escape follow the ARIA combobox pattern.
 */
export function ComboBox<T extends object>({
  label,
  description,
  errorMessage,
  placeholder,
  children,
  emptyText,
  hideLabel,
  hideButton,
  inputRef,
  keyShortcuts,
  inputClassName,
  className,
  ...props
}: ComboBoxProps<T>) {
  return (
    <RACComboBox {...props} className={withClass(className, 'flex flex-col gap-1')}>
      <Label className={cx(fieldLabel, hideLabel && 'sr-only')}>
        {label}
        {props.isRequired && (
          <span aria-hidden="true" className="text-danger">
            {' '}
            *
          </span>
        )}
      </Label>
      <div className="relative flex">
        <Input
          ref={inputRef}
          placeholder={placeholder}
          aria-keyshortcuts={keyShortcuts}
          className={cx(control, 'min-w-0 flex-1 placeholder:text-muted', !hideButton && 'pe-8', inputClassName)}
        />
        {!hideButton && (
          <RACButton className="absolute end-0 top-0 h-full w-8 inline-flex items-center justify-center text-muted cursor-pointer" aria-label={label}>
            <Icon name="chevron-down" size={14} />
          </RACButton>
        )}
      </div>
      {description && (
        <Text slot="description" className="text-xs text-muted">
          {description}
        </Text>
      )}
      <FieldError className="text-xs text-danger">{errorMessage}</FieldError>
      <Popover className="signature bg-surface min-w-(--trigger-width) p-1 animate-fade-in outline-none">
        <ListBox
          className="outline-none max-h-72 overflow-auto"
          renderEmptyState={() => <p className="m-0 px-3 py-2 text-sm text-muted">{emptyText ?? '—'}</p>}
        >
          {children}
        </ListBox>
      </Popover>
    </RACComboBox>
  );
}

export type { Key };
