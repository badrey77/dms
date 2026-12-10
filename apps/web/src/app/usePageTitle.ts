import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router';

/** Sets `document.title` (SC 2.4.2): "<page> · <tenant> · DMS", or "<page> · DMS" without a tenant. */
export function usePageTitle(page: string, tenantName?: string) {
  useEffect(() => {
    document.title = [page, tenantName, 'DMS'].filter(Boolean).join(' · ');
  }, [page, tenantName]);
}

/**
 * Route-change focus management (UI plan §4.5): after a client-side navigation, move focus to the page's h1 so
 * screen-reader and keyboard users land on the new content. The initial page load (location key "default")
 * keeps the browser default, so the skip link stays first in tab order.
 */
export function useFocusOnNavigate<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const location = useLocation();
  const initial = location.key === 'default';
  // Only a new page (pathname) moves focus. Search-param updates (sort, selection, viewer page) keep focus
  // where the user is, e.g. in the grid or the page area.
  useEffect(() => {
    if (initial) return;
    ref.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberately pathname only
  }, [location.pathname]);
  return ref;
}
