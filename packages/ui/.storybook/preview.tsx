import type { Preview } from '@storybook/react-vite';
import '../src/fonts';
import './storybook.css';

const preview: Preview = {
  parameters: {
    layout: 'padded',
    a11y: { test: 'error' },
    backgrounds: { disable: true },
  },
  globalTypes: {
    density: {
      description: 'UI density',
      toolbar: { title: 'Density', items: ['comfortable', 'compact'], dynamicTitle: true },
    },
  },
  initialGlobals: { density: 'comfortable' },
  decorators: [
    (Story, context) => {
      document.documentElement.dataset.density = context.globals.density as string;
      return <Story />;
    },
  ],
};

export default preview;
