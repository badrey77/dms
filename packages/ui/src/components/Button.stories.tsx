import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button, IconButton, LinkButton } from './Button';
import { Icon } from './Icon';
import { Link } from './Link';

const meta = {
  title: 'Controls/Button',
  component: Button,
  args: { children: 'Upload', variant: 'primary' },
  argTypes: { variant: { control: 'inline-radio', options: ['primary', 'secondary', 'ghost', 'danger'] } },
} satisfies Meta<typeof Button>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Primary: Story = {};
export const Secondary: Story = { args: { variant: 'secondary', children: 'Cancel' } };
export const Ghost: Story = { args: { variant: 'ghost', children: 'More' } };
export const Danger: Story = { args: { variant: 'danger', children: 'Delete' } };
export const Disabled: Story = { args: { isDisabled: true } };

export const AllVariants: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-3">
      <Button variant="primary">
        <Icon name="folder" /> New folder
      </Button>
      <Button variant="secondary">Secondary</Button>
      <Button variant="ghost">Ghost</Button>
      <Button variant="danger">Delete</Button>
      <IconButton aria-label="Close">
        <Icon name="close" />
      </IconButton>
      <LinkButton href="#">Link button</LinkButton>
      <Link href="#">Text link</Link>
    </div>
  ),
};
