import '@testing-library/jest-dom/vitest';
import { handlers, resetMockData } from '@dms/api-client/mocks';
import { cleanup } from '@testing-library/react';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { initI18n } from '../app/i18n';
import { resetRedirectGuard } from '../features/auth/session';

export const server = setupServer(...handlers);

initI18n('en');

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('dms.mock.stageMs', '0'); // ingest jobs finish on the first poll unless a test says otherwise
  resetMockData();
  document.cookie = 'dms_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  resetRedirectGuard();
});
afterEach(() => {
  cleanup();
  server.resetHandlers();
});
afterAll(() => server.close());
