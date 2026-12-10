import { handlers } from '@dms/api-client/mocks';
import { setupWorker } from 'msw/browser';

/** MSW service worker for `VITE_MOCK=1` (worker script: public/mockServiceWorker.js). */
export const worker = setupWorker(...handlers);
