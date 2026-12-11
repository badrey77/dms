import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { applyDensity, useDensity, type Density } from '../density';
import { Radio, RadioGroup, Segment, SegmentedControl } from './Choice';
import { Icon } from './Icon';

const meta = { title: 'Controls/Choice' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const DensityRadioGroup: Story = {
  render: function Render() {
    const density = useDensity();
    return (
      <RadioGroup label="Density" description="Applies to every list and table at once." value={density} onChange={(v) => applyDensity(v as Density)}>
        <Radio value="comfortable" description="Rows 40 px, controls 36 px">
          Comfortable
        </Radio>
        <Radio value="compact" description="Rows 32 px, controls 28 px">
          Compact
        </Radio>
      </RadioGroup>
    );
  },
};

export const HorizontalRadioGroup: Story = {
  render: () => (
    <RadioGroup label="Language" orientation="horizontal" defaultValue="en">
      <Radio value="auto">Browser language</Radio>
      <Radio value="en">English</Radio>
      <Radio value="fr">Français</Radio>
    </RadioGroup>
  ),
};

export const RadioGroupError: Story = {
  render: () => (
    <RadioGroup label="Default document view" isInvalid errorMessage="Choose a view.">
      <Radio value="page">Page</Radio>
      <Radio value="text">Text</Radio>
      <Radio value="both" isDisabled>
        Both
      </Radio>
    </RadioGroup>
  ),
};

export const ViewModeSegments: Story = {
  render: function Render() {
    const [view, setView] = useState<'page' | 'text' | 'both'>('page');
    return (
      <div className="flex flex-col gap-3 items-start">
        <SegmentedControl aria-label="View" value={view} onChange={setView}>
          <Segment id="page">
            <Icon name="image" size={14} />
            Page
          </Segment>
          <Segment id="text">
            <Icon name="document" size={14} />
            Text
          </Segment>
          <Segment id="both">Both</Segment>
        </SegmentedControl>
        <p className="m-0 text-sm text-fg">Selected: {view}</p>
      </div>
    );
  },
};
