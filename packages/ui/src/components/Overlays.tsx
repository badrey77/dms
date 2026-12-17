import type { ReactNode } from 'react';
import {
  Dialog as RACDialog,
  type DialogProps as RACDialogProps,
  Heading,
  Menu as RACMenu,
  MenuItem as RACMenuItem,
  type MenuItemProps as RACMenuItemProps,
  type MenuProps as RACMenuProps,
  MenuTrigger,
  type MenuTriggerProps,
  Modal,
  ModalOverlay,
  OverlayArrow,
  Popover,
  type PopoverProps,
  Separator,
  Tooltip as RACTooltip,
  TooltipTrigger,
  type TooltipTriggerComponentProps,
} from 'react-aria-components';
import { cx, withClass } from '../utils';
import { Button } from './Button';

/* ---------------------------------------------------------------- Menu */

export interface MenuProps<T> extends RACMenuProps<T> {
  /** The trigger element (usually a Button). */
  trigger: ReactNode;
  placement?: PopoverProps['placement'];
  triggerProps?: Omit<MenuTriggerProps, 'children'>;
  /** Non-interactive content above the items (e.g. the signed-in user's name and email). */
  header?: ReactNode;
}

/** Dropdown menu: trigger + popover + ARIA menu (arrow keys, typeahead, Escape restores focus). */
export function Menu<T extends object>({ trigger, placement = 'bottom end', triggerProps, header, className, ...props }: MenuProps<T>) {
  return (
    <MenuTrigger {...triggerProps}>
      {trigger}
      <Popover placement={placement} className="signature bg-surface min-w-48 p-1 animate-fade-in outline-none">
        {header && <div className="px-3 py-2 border-b border-subtle mb-1">{header}</div>}
        <RACMenu {...props} className={withClass(className, 'outline-none max-h-[inherit] overflow-auto')} />
      </Popover>
    </MenuTrigger>
  );
}

export function MenuItem(props: RACMenuItemProps) {
  const textValue = props.textValue ?? (typeof props.children === 'string' ? props.children : undefined);
  return (
    <RACMenuItem
      {...props}
      textValue={textValue}
      className={withClass(
        props.className,
        ({ isFocused, isDisabled }) =>
          cx(
            'flex items-center gap-2 px-3 min-h-8 rounded-control text-sm text-ink cursor-pointer outline-none',
            isFocused && 'bg-selected',
            isDisabled && 'opacity-60 cursor-not-allowed',
          ),
      )}
    />
  );
}

export function MenuSeparator() {
  return <Separator className="my-1 border-t border-subtle" />;
}

/* ---------------------------------------------------------------- Tooltip */

export interface TooltipProps extends Omit<TooltipTriggerComponentProps, 'children'> {
  content: ReactNode;
  children: ReactNode;
}

/** Tooltip on hover and keyboard focus; dismissible with Escape (SC 1.4.13). */
export function Tooltip({ content, children, delay = 600, ...props }: TooltipProps) {
  return (
    <TooltipTrigger delay={delay} {...props}>
      {children}
      <RACTooltip offset={6} className="bg-ink text-white text-xs px-2 py-1 rounded-control max-w-64 animate-fade-in">
        <OverlayArrow>
          <svg width={8} height={8} viewBox="0 0 8 8" className="fill-ink" aria-hidden="true">
            <path d="M0 0 L4 4 L8 0" />
          </svg>
        </OverlayArrow>
        {content}
      </RACTooltip>
    </TooltipTrigger>
  );
}

/* ---------------------------------------------------------------- Dialog */

export interface DialogProps extends Omit<RACDialogProps, 'children'> {
  title: string;
  children: ReactNode;
  /** Footer buttons; receives `close`. */
  actions?: (close: () => void) => ReactNode;
  isOpen?: boolean;
  onOpenChange?: (isOpen: boolean) => void;
  isDismissable?: boolean;
  /** Width: `md` (default, 32rem), `lg` (48rem) or `xl` (64rem). */
  size?: 'md' | 'lg' | 'xl';
  /** `center` (default) or `end`: a full-height drawer on the inline-end side (still a modal dialog). */
  placement?: 'center' | 'end';
}

const dialogWidth = { md: 'max-w-lg', lg: 'max-w-3xl', xl: 'max-w-5xl' } as const;

/** Modal dialog with focus trap, labelled by its title, signature border + hard shadow. */
export function Dialog({ title, children, actions, isOpen, onOpenChange, isDismissable = true, size = 'md', placement = 'center', ...props }: DialogProps) {
  const drawer = placement === 'end';
  return (
    <ModalOverlay
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable={isDismissable}
      className={cx('fixed inset-0 z-50 flex bg-ink/40', drawer ? 'justify-end' : 'items-center justify-center p-4')}
    >
      <Modal className={cx('w-full', drawer ? 'h-full max-w-xl' : dialogWidth[size])}>
        <RACDialog
          {...props}
          className={cx('signature bg-surface p-6 outline-none animate-fade-in overflow-auto', drawer ? 'h-full max-h-dvh' : 'max-h-[calc(100dvh-2rem)]')}
        >
          {({ close }) => (
            <>
              <Heading slot="title" className="m-0 mb-3 text-lg font-semibold text-ink">
                {title}
              </Heading>
              <div className="text-fg">{children}</div>
              {actions && <div className="flex justify-end gap-2 mt-6">{actions(close)}</div>}
            </>
          )}
        </RACDialog>
      </Modal>
    </ModalOverlay>
  );
}

export interface AlertDialogProps extends Omit<DialogProps, 'actions' | 'role'> {
  confirmLabel: string;
  cancelLabel: string;
  destructive?: boolean;
  onConfirm: () => void;
}

/** Confirmation dialog (`role="alertdialog"`). */
export function AlertDialog({ confirmLabel, cancelLabel, destructive, onConfirm, ...props }: AlertDialogProps) {
  return (
    <Dialog
      {...props}
      role="alertdialog"
      isDismissable={false}
      actions={(close) => (
        <>
          <Button onPress={close}>{cancelLabel}</Button>
          <Button
            variant={destructive ? 'danger' : 'primary'}
            onPress={() => {
              onConfirm();
              close();
            }}
          >
            {confirmLabel}
          </Button>
        </>
      )}
    />
  );
}
