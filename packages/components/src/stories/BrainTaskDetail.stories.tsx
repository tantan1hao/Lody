import type { Meta, StoryObj } from '@storybook/react';
import { BrainTaskDetail } from '@/components/jiangong/brain-task-detail';
import { Dialog, DialogContent } from '@/ui/dialog';

const now = new Date('2026-12-07T08:00:00Z');
const task = {
  id: 'flow:example',
  title: 'Check the monitoring panel on a phone',
  status: '进行中',
  owner: 'gpt-6.2-sol',
  round: 2,
  updatedAt: '2026-12-07T07:10:00Z',
  note: 'Check that the active row is in view and the receipt follows the execution machine.',
};
const meta = {
  title: 'Workspace/BrainTaskDetail',
  component: BrainTaskDetail,
  args: { task, now },
  decorators: [
    (Story) => (
      <Dialog open>
        <DialogContent aria-describedby={undefined}>
          <Story />
        </DialogContent>
      </Dialog>
    ),
  ],
} satisfies Meta<typeof BrainTaskDetail>;
export default meta;
type Story = StoryObj<typeof meta>;

export const WaitingForFirstMessage: Story = {
  args: { task: { ...task, round: 1, talk: 'steer' } },
};

export const LatestMessage: Story = {
  args: {
    task: { ...task, talk: 'steer' },
    live: {
      last: 'The active row is fully visible. I’ll check the receipt next.',
      lastAt: '2026-12-07T07:57:00Z',
    },
  },
};

export const WaitingForDecision: Story = {
  args: {
    task: { ...task, status: '等长官', deadline: '12-07 16:00', product: '/example/report.html' },
  },
};
