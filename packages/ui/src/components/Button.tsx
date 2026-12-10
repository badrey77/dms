import {
  Button as RACButton,
  type ButtonProps as RACButtonProps,
  Link as RACLink,
  type LinkProps as RACLinkProps,
} from 'react-aria-components';
import { cx, withClass } from '../utils';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

const base =
  'inline-flex items-center justify-center gap-2 h-control min-w-6 px-3 rounded-control font-medium text-sm ' +
  'whitespace-nowrap select-none transition-colors cursor-pointer ' +
  'disabled:cursor-not-allowed disabled:opacity-60 data-[disabled]:cursor-not-allowed data-[disabled]:opacity-60';

const variants: Record<ButtonVariant, string> = {
  primary: 'bg-primary text-white border border-primary hover:bg-primary-hover data-[pressed]:bg-primary-hover',
  secondary: 'bg-surface text-ink border border-control hover:bg-hover data-[pressed]:bg-hover',
  ghost: 'bg-transparent text-ink border border-transparent hover:bg-hover data-[pressed]:bg-hover',
  danger: 'bg-danger text-white border border-danger hover:bg-danger-hover data-[pressed]:bg-danger-hover',
};

export function buttonClass(variant: ButtonVariant = 'secondary', extra?: string): string {
  return cx(base, variants[variant], extra);
}

export interface ButtonProps extends RACButtonProps {
  variant?: ButtonVariant;
}

/** Accessible button (React Aria): press events, keyboard, disabled and pending states. */
export function Button({ variant = 'secondary', className, ...props }: ButtonProps) {
  return <RACButton {...props} className={withClass(className, buttonClass(variant))} />;
}

export interface IconButtonProps extends Omit<ButtonProps, 'aria-label'> {
  /** Required: icon-only controls must have an accessible name. */
  'aria-label': string;
}

/** Icon-only button; 28px minimum target (SC 2.5.8 needs >= 24px). */
export function IconButton({ variant = 'ghost', className, ...props }: IconButtonProps) {
  return <RACButton {...props} className={withClass(className, buttonClass(variant, 'px-0 w-7 min-w-7 h-7'))} />;
}

export interface LinkButtonProps extends RACLinkProps {
  variant?: ButtonVariant;
}

/** A link that looks like a button (navigation, not action). */
export function LinkButton({ variant = 'secondary', className, ...props }: LinkButtonProps) {
  return <RACLink {...props} className={withClass(className, buttonClass(variant, 'no-underline'))} />;
}
