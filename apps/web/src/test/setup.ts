import '@testing-library/jest-dom/vitest';
import { handlers, resetMockData, resetMockPlatform } from '@dms/api-client/mocks';
import { cleanup, configure } from '@testing-library/react';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { initI18n } from '../app/i18n';
import { resetRedirectGuard } from '../features/auth/session';
import { markWorkspaceSuspended } from '../features/tenant/suspended';

// jsdom has no canvas or module workers: pdf.js "fails to load", so the viewer uses its page-image fallback
// (the pdf.js path is covered by the Playwright suites in a real browser).
vi.mock('../features/viewer/pdf/pdfjs', () => ({
  PDFJS_ASSETS: '/pdfjs/',
  loadPdfjs: () => Promise.reject(new Error('pdf.js is not available in jsdom')),
  openPdf: () => Promise.reject(new Error('pdf.js is not available in jsdom')),
}));

export const server = setupServer(...handlers);

initI18n('en');

// Lazy route chunks (viewer, admin pages) transform on first import; under a parallel run that can exceed the 1 s default.
configure({ asyncUtilTimeout: 5000 });

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('dms.mock.stageMs', '0'); // ingest jobs finish on the first poll unless a test says otherwise
  resetMockData();
  resetMockPlatform();
  markWorkspaceSuspended(false);
  document.cookie = 'dms_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  resetRedirectGuard();
});
afterEach(() => {
  cleanup();
  server.resetHandlers();
});
afterAll(() => server.close());
