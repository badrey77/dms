/** Joins truthy class names. */
export function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

type RenderClassName<T> = string | ((values: T & { defaultClassName: string | undefined }) => string) | undefined;

/** Merges a base class (static or computed from RAC render props) with a consumer `className` prop. */
export function withClass<T>(className: RenderClassName<T>, base: string | ((values: T) => string)) {
  return (values: T & { defaultClassName: string | undefined }) =>
    cx(typeof base === 'function' ? base(values) : base, typeof className === 'function' ? className(values) : className);
}

/** Initials for an avatar: "Alice Martin" -> "AM". */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase();
}
