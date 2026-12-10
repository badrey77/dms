import { Link as RACLink, type LinkProps as RACLinkProps } from 'react-aria-components';
import { withClass } from '../utils';

export type LinkProps = RACLinkProps;

/** Text link. Underlined so it is not identified by colour alone (SC 1.4.1). */
export function Link({ className, ...props }: LinkProps) {
  return (
    <RACLink
      {...props}
      className={withClass(
        className,
        'text-primary underline underline-offset-2 hover:text-primary-hover cursor-pointer rounded-sm',
      )}
    />
  );
}
