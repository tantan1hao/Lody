import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';

import { buildHomeGlance, MobileHomeFeed } from '@/components/mobile/mobile-home-glance';
import '@/components/mobile/mobile-action-home.css';

const now = Date.parse('2026-12-03T12:05:00.000Z');
const hour = 60 * 60 * 1000;

const rows = buildHomeGlance({
  brain: {
    needsYou: [
      {
        id: 'decide',
        title: '需要你拍板的发布日期',
        status: '等长官',
        updatedAt: '2026-12-03T12:00:00.000Z',
        deadline: '12-03 16:00',
        note: '回 是 或 否',
        product: '/scratch/report.html',
      },
      {
        id: 'decide2',
        title: '另一件要定',
        status: '等长官',
        updatedAt: '2026-12-03T10:00:00.000Z',
      },
    ],
    running: [{ id: 'run', title: '首页空态', status: '进行中', updatedAt: '2026-12-03T11:00:00.000Z' }],
  },
  cards: [
    { tone: 'bad', title: '登录回归没过', updatedAtMs: Date.parse('2026-12-03T07:00:00.000Z') },
    { tone: 'warn', title: '截图没验全', updatedAtMs: Date.parse('2026-12-03T11:30:00.000Z') },
  ],
  nowMs: now,
});

const meta = {
  title: 'Mobile/MobileHomeGlance',
  component: MobileHomeFeed,
  parameters: { layout: 'fullscreen' },
  globals: { locale: 'zh_CN' },
  args: {
    now,
    onOpenCard: fn(),
    onHandToBrain: fn(),
    onOpenGlance: fn(),
  },
  decorators: [
    (Story) => (
      <div className="bg-background text-foreground" style={{ width: 390 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof MobileHomeFeed>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Watching: Story = {
  args: {
    cards: [],
    sync: now,
    glance: rows,
  },
};

export const Stale: Story = {
  args: {
    cards: [],
    sync: now - 3 * hour,
    glance: rows,
  },
};

export const Clear: Story = {
  args: {
    cards: [],
    sync: 'unknown',
    glance: { kind: 'clear' },
  },
};

export const RadarAboveGlance: Story = {
  args: {
    cards: [
      {
        id: 'lead',
        action: '请看这条结论',
        who: '黑子健',
        where: '项目群',
        sourceKind: 'group',
        sentAt: now / 1000 - 60,
        lane: 'now',
      },
    ],
    sync: now,
    glance: rows,
  },
};
