import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ROW_HEIGHT, applyDensity, useDensity } from '../density';
import { Radio, RadioGroup, Segment, SegmentedControl } from './Choice';

afterEach(() => {
  delete document.documentElement.dataset.density;
});

describe('RadioGroup', () => {
  it('is a labelled radiogroup; arrows move the selection', async () => {
    const onChange = vi.fn();
    render(
      <RadioGroup label="Density" description="Rows and controls" defaultValue="comfortable" onChange={onChange}>
        <Radio value="comfortable">Comfortable</Radio>
        <Radio value="compact" description="Smaller rows">
          Compact
        </Radio>
      </RadioGroup>,
    );
    const group = screen.getByRole('radiogroup', { name: 'Density' });
    expect(group).toHaveAccessibleDescription('Rows and controls');
    expect(screen.getByRole('radio', { name: /Comfortable/ })).toBeChecked();
    await userEvent.tab();
    await userEvent.keyboard('{ArrowDown}');
    expect(onChange).toHaveBeenCalledWith('compact');
    expect(screen.getByRole('radio', { name: /Compact/ })).toBeChecked();
  });
});

describe('SegmentedControl', () => {
  function View() {
    const [v, setV] = useState<'page' | 'text' | 'both'>('page');
    return (
      <>
        <SegmentedControl aria-label="View" value={v} onChange={setV}>
          <Segment id="page">Page</Segment>
          <Segment id="text">Text</Segment>
          <Segment id="both">Both</Segment>
        </SegmentedControl>
        <output>{v}</output>
      </>
    );
  }

  it('keeps exactly one item selected', async () => {
    render(<View />);
    const group = screen.getByRole('radiogroup', { name: 'View' });
    expect(group).toBeInTheDocument();
    const text = screen.getByRole('radio', { name: 'Text' });
    await userEvent.click(text);
    expect(text).toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent('text');
    // Clicking the selected one does not clear the selection.
    await userEvent.click(text);
    expect(text).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Page' })).not.toBeChecked();
  });
});

describe('density', () => {
  function Probe() {
    const d = useDensity();
    return <span data-testid="d">{`${d}:${ROW_HEIGHT[d]}`}</span>;
  }

  it('applies app-wide through <html data-density> and notifies subscribers', async () => {
    const { unmount } = render(<Probe />);
    expect(screen.getByTestId('d')).toHaveTextContent('comfortable:40');
    await act(async () => {
      applyDensity('compact');
      await Promise.resolve();
    });
    expect(document.documentElement.dataset.density).toBe('compact');
    expect(screen.getByTestId('d')).toHaveTextContent('compact:32');
    unmount();
  });
});
