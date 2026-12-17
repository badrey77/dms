import { setMockUser } from '@dms/api-client/mocks';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';
import { stageStatuses, StageTimeline } from './upload/StageTimeline';

/** Phase 8 screens on the acme mock tenant with the `phase8` seed (three failed jobs of bob), as ada (admin). */
beforeEach(() => {
  localStorage.setItem('dms.mock.sample', 'phase8');
  setMockUser('acme', 'admin');
});

describe('stage timeline (T8.42)', () => {
  const job = {
    stages: ['scan', 'register', 'normalize', 'cleanup', 'ocr', 'classify', 'file'] as never,
    status: 'running' as const,
    stage: 'ocr' as never,
    runs: [
      { stage: 'scan', attempt: 1, status: 'done', startedAt: null, finishedAt: null, error: null },
      { stage: 'register', attempt: 1, status: 'done', startedAt: null, finishedAt: null, error: null },
      { stage: 'normalize', attempt: 1, status: 'done', startedAt: null, finishedAt: null, error: null },
      { stage: 'cleanup', attempt: 1, status: 'skipped', startedAt: null, finishedAt: null, error: null },
    ] as never,
  };

  it('derives done, skipped, running and pending from the runs and the current stage', () => {
    expect(stageStatuses(job).map((s) => s.status)).toEqual(['done', 'done', 'done', 'skipped', 'running', 'pending', 'pending']);
  });

  it('says every state in text, not by icon alone', () => {
    render(<StageTimeline job={job} />);
    const list = screen.getByRole('list', { name: 'Processing stages' });
    expect(within(list).getByText('OCR').closest('li')).toHaveTextContent('OCR: in progress');
    expect(within(list).getByText('cleanup').closest('li')).toHaveTextContent('cleanup: skipped');
  });
});

describe('Admin → Pipeline (T8.43)', () => {
  it('lists failed jobs with their stage and reason, and retries one from an earlier stage', async () => {
    const user = userEvent.setup();
    renderApp('/admin/pipeline');
    expect(await screen.findByRole('heading', { level: 1, name: 'Pipeline' })).toBeInTheDocument();
    const grid = await screen.findByRole('grid', { name: 'Jobs' });
    const before = within(grid).getAllByTestId('pipeline-job-status').length;
    expect(before).toBeGreaterThanOrEqual(3);
    expect(within(grid).getAllByText(/Failed at OCR: text recognition failed/).length).toBe(2);
    expect(within(grid).getByText(/Failed at normalize: the file could not be converted to PDF/)).toBeInTheDocument();

    await user.click(within(grid).getByRole('button', { name: 'Retry ocrfail-lease-scan.tif' }));
    expect(await screen.findByRole('menuitem', { name: 'Retry from normalize' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Retry from OCR' })).toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'Retry from OCR' }));
    // The retried job leaves the failed list (it is running again).
    await waitFor(() => expect(within(screen.getByRole('grid', { name: 'Jobs' })).getAllByTestId('pipeline-job-status')).toHaveLength(before - 1));
  });

  it('is not shown to someone without admin.pipeline', async () => {
    setMockUser('acme', 'alice');
    renderApp('/admin/pipeline');
    expect(await screen.findByText(/permission/i)).toBeInTheDocument();
  });
});
