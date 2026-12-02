import type { Meta, StoryObj } from '@storybook/react';
import {
  BellRing,
  Folders,
  ListTodo,
  MessageCircle,
  Radar as RadarIcon,
  Settings,
} from 'lucide-react';
import { useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fn } from 'storybook/test';

import { MobileHomeCards, type MobileHomeCard } from '@/components/mobile/mobile-home-cards';
import { MobileMoreScreen, type MobileMoreEntry } from '@/components/mobile/mobile-more-screen';
import '@/components/mobile/mobile-action-home.css';

const syntheticCards: MobileHomeCard[] = [
  {
    kind: 'decisions',
    items: [{ id: 'synthetic-decision', title: 'mobile.preview.decisions', description: '' }],
  },
  {
    kind: 'radar',
    items: [{ id: 'synthetic-radar', title: 'mobile.preview.radar', description: '' }],
  },
  {
    kind: 'activity',
    items: [
      { id: 'synthetic-running', title: 'mobile.preview.activity', description: '' },
      { id: 'synthetic-finished', title: 'mobile.preview.finished', description: '' },
    ],
  },
];

function PreviewFrame({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="mobile-action-home mx-auto min-h-screen w-full max-w-[390px] bg-background text-foreground">
      <p role="note" className="border-b px-5 py-3 text-sm text-muted-foreground">
        {t('mobile.preview.notice')}
      </p>
      {children}
    </div>
  );
}

function CardsPreview({ cards, onOpen }: ComponentProps<typeof MobileHomeCards>) {
  const { t } = useTranslation();
  return (
    <section className="mobile-action-overview px-5 pb-6 pt-7">
      <p className="text-sm text-muted-foreground">{t('mobile.action.eyebrow')}</p>
      <h1 className="mb-6 mt-2 text-[30px] font-semibold tracking-tight">
        {t('mobile.action.greeting')}
      </h1>
      <MobileHomeCards
        cards={cards.map((card) => ({
          ...card,
          items: card.items.map((item) => ({ ...item, title: t(item.title) })),
        }))}
        onOpen={onOpen}
      />
    </section>
  );
}

const onMoreOpen = fn();
const onMorePin = fn();

function MorePreview({ empty = false, pinned = false }: { empty?: boolean; pinned?: boolean }) {
  const { t } = useTranslation();
  const [pinnedId, setPinnedId] = useState<string | null>(pinned ? 'projects' : null);
  const entries: MobileMoreEntry[] = [
    {
      id: 'projects',
      title: t('mobile.more.projects'),
      description: t('mobile.more.projectsDescription'),
      icon: <Folders />,
      onOpen: () => onMoreOpen('projects'),
    },
    {
      id: 'chat',
      title: t('mobile.more.chats'),
      description: t('mobile.more.chatsDescription'),
      icon: <MessageCircle />,
      onOpen: () => onMoreOpen('chat'),
    },
    {
      id: 'board',
      title: t('mobile.more.board'),
      description: t('mobile.more.boardDescription'),
      icon: <RadarIcon />,
      onOpen: () => onMoreOpen('board'),
    },
    {
      id: 'tasks',
      title: t('mobile.more.tasks'),
      description: t('mobile.more.tasksDescription'),
      icon: <ListTodo />,
      onOpen: () => onMoreOpen('tasks'),
    },
    {
      id: 'inbox',
      title: t('mobile.more.inbox'),
      description: t('mobile.more.inboxDescription'),
      icon: <BellRing />,
      onOpen: () => onMoreOpen('inbox'),
    },
    {
      id: 'settings',
      title: t('mobile.more.settings'),
      description: t('mobile.more.settingsDescription'),
      icon: <Settings />,
      onOpen: () => onMoreOpen('settings'),
    },
  ];
  return (
    <section className="px-5 pb-6 pt-7">
      <h1 className="mb-6 text-[30px] font-semibold">{t('mobile.more.title')}</h1>
      <MobileMoreScreen
        entries={empty ? [] : entries}
        pinnedId={pinnedId}
        onPin={(id) => {
          setPinnedId(id);
          onMorePin(id);
        }}
      />
    </section>
  );
}

const meta = {
  title: 'Mobile/MobileActionCards',
  component: MobileHomeCards,
  subcomponents: { MobileMoreScreen },
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'Synthetic presentation fixtures only. No dashboard, machine metadata, task board, radar feed, navigation, or persistent pinning is connected. Use the locale and theme toolbars to compare English/Chinese and light/dark. More stories expose the pin/unpin menu via the ellipsis or a long press; changes stay in story state.',
      },
    },
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <PreviewFrame>
        <Story />
      </PreviewFrame>
    ),
  ],
  args: { cards: [], onOpen: fn() },
  render: (args) => <CardsPreview {...args} />,
} satisfies Meta<typeof MobileHomeCards>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = { args: { cards: [] } };
export const Decisions: Story = {
  args: { cards: syntheticCards.filter((card) => card.kind === 'decisions') },
};
export const Activity: Story = {
  args: { cards: syntheticCards.filter((card) => card.kind === 'activity') },
};
export const Radar: Story = {
  args: { cards: syntheticCards.filter((card) => card.kind === 'radar') },
};
export const All: Story = { args: { cards: syntheticCards } };
export const More: Story = { render: () => <MorePreview /> };
export const MorePinned: Story = { render: () => <MorePreview pinned /> };
export const MoreEmpty: Story = { render: () => <MorePreview empty /> };
