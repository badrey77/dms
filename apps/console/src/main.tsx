import '@dms/ui/fonts';
import './index.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';

async function enableMocks() {
  if (import.meta.env.VITE_MOCK !== '1') return;
  const [{ handlers }, { setupWorker }] = await Promise.all([import('@dms/api-client/mocks'), import('msw/browser')]);
  await setupWorker(...handlers).start({ onUnhandledRequest: 'bypass', quiet: true });
}

void enableMocks().then(() => {
  const container = document.getElementById('root');
  if (!container) throw new Error('#root missing');
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
