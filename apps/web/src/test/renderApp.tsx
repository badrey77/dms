import { render } from '@testing-library/react';
import { createMemoryRouter } from 'react-router';
import { App } from '../app/App';
import { createQueryClient } from '../app/queryClient';
import { routes } from '../app/routes';

/** Renders the full app (real routes, providers and MSW handlers) at `path`. */
export function renderApp(path = '/') {
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
  let router: ReturnType<typeof createMemoryRouter> | undefined;
  const utils = render(
    <App
      queryClient={queryClient}
      routes={routes}
      createRouter={(r) => {
        router = createMemoryRouter(r, { initialEntries: [path] });
        return router;
      }}
    />,
  );
  return { ...utils, queryClient, router: router! };
}

/** Points the app (and the mocks' tenant resolution) at another host, e.g. "globex.localhost". */
export function setHost(hostname: string) {
  const url = new URL(`http://${hostname}:3000/`);
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      ...url,
      href: url.href,
      origin: url.origin,
      host: url.host,
      hostname: url.hostname,
      pathname: '/',
      search: '',
      hash: '',
      assign: () => undefined,
      reload: () => undefined,
    },
  });
}
