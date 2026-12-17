import type { ReactNode } from 'react';
import {
  Checkbox as RACCheckbox,
  type CheckboxProps as RACCheckboxProps,
  FieldError,
  Input,
  Label,
  Tab as RACTab,
  TabList as RACTabList,
  type TabListProps,
  TabPanel as RACTabPanel,
  type TabPanelProps,
  type TabProps,
  Tabs as RACTabs,
  type TabsProps,
  Text,
  TextArea as RACTextArea,
  TextField as RACTextField,
  type TextFieldProps as RACTextFieldProps,
} from 'react-aria-components';
import { cx, withClass } from '../utils';
import { Icon } from './Icon';

/* ---------------------------------------------------------------- TextField */

export interface TextFieldProps extends RACTextFieldProps {
  label: string;
  description?: string;
  errorMessage?: string;
  placeholder?: string;
}

/** Labelled text input; description and error are linked via aria-describedby. */
export function TextField({ label, description, errorMessage, placeholder, className, ...props }: TextFieldProps) {
  return (
    <RACTextField {...props} className={withClass(className, 'flex flex-col gap-1')}>
      <Label className="text-sm font-medium text-ink">{label}</Label>
      <Input
        dir="auto"
        placeholder={placeholder}
        className={({ isInvalid, isDisabled }) =>
          cx(
            'h-control px-2 rounded-control border bg-surface text-ink text-sm placeholder:text-muted',
            isInvalid ? 'border-danger border-2' : 'border-control',
            isDisabled && 'opacity-60',
          )
        }
      />
      {description && (
        <Text slot="description" className="text-xs text-muted">
          {description}
        </Text>
      )}
      <FieldError className="text-xs text-danger flex items-center gap-1">{errorMessage}</FieldError>
    </RACTextField>
  );
}

export interface TextAreaFieldProps extends TextFieldProps {
  rows?: number;
}

/** Labelled multi-line input (e.g. a version comment). */
export function TextAreaField({ label, description, errorMessage, placeholder, rows = 3, className, ...props }: TextAreaFieldProps) {
  return (
    <RACTextField {...props} className={withClass(className, 'flex flex-col gap-1')}>
      <Label className="text-sm font-medium text-ink">{label}</Label>
      <RACTextArea
        dir="auto"
        rows={rows}
        placeholder={placeholder}
        className={({ isInvalid, isDisabled }) =>
          cx(
            'px-2 py-1.5 rounded-control border bg-surface text-ink text-sm placeholder:text-muted resize-y',
            isInvalid ? 'border-danger border-2' : 'border-control',
            isDisabled && 'opacity-60',
          )
        }
      />
      {description && (
        <Text slot="description" className="text-xs text-muted">
          {description}
        </Text>
      )}
      <FieldError className="text-xs text-danger flex items-center gap-1">{errorMessage}</FieldError>
    </RACTextField>
  );
}

/* ---------------------------------------------------------------- Checkbox */

export interface CheckboxProps extends Omit<RACCheckboxProps, 'children'> {
  children?: ReactNode;
}

export function Checkbox({ children, className, ...props }: CheckboxProps) {
  return (
    <RACCheckbox {...props} className={withClass(className, 'group inline-flex items-center gap-2 text-sm text-ink cursor-pointer min-h-6')}>
      {({ isSelected, isIndeterminate }) => (
        <>
          <span
            className={cx(
              'inline-flex items-center justify-center w-4 h-4 rounded-sm border-2',
              isSelected || isIndeterminate ? 'bg-ink border-ink text-white' : 'bg-surface border-control',
            )}
          >
            {isSelected && <Icon name="check" size={12} strokeWidth={3} />}
            {isIndeterminate && <span className="block w-2 h-0.5 bg-white" />}
          </span>
          {children}
        </>
      )}
    </RACCheckbox>
  );
}

/* ---------------------------------------------------------------- Tabs */

export function Tabs(props: TabsProps) {
  return <RACTabs {...props} className={withClass(props.className, 'flex flex-col')} />;
}

export function TabList<T extends object>(props: TabListProps<T>) {
  return <RACTabList {...props} className={withClass(props.className, 'flex gap-1 border-b border-subtle')} />;
}

export function Tab(props: TabProps) {
  return (
    <RACTab
      {...props}
      className={withClass(props.className, ({ isSelected }) =>
        cx(
          'px-3 h-control inline-flex items-center text-sm cursor-pointer border-b-2 -mb-px outline-none',
          isSelected ? 'border-ink text-ink font-semibold' : 'border-transparent text-muted hover:text-ink',
        ),
      )}
    />
  );
}

export function TabPanel(props: TabPanelProps) {
  return <RACTabPanel {...props} className={withClass(props.className, 'py-4 outline-none')} />;
}
