import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { groupSidebarWorthSeeing, hasSidebarUnread } from '../src/components/sidebar-worth-seeing';
import { SidebarBrainTaskSection } from '../src/components/sidebar-brain-tasks';

describe('sidebar unread', () => {
  it('marks exactly the sessions with relevant new activity in the 45-row sample', () => {
    const personal = Array.from({ length: 3 }, () => hasSidebarUnread({ lastMessageAt: 200 }));
    const participated = Array.from({ length: 2 }, () =>
      hasSidebarUnread(
        { lastMessageAt: 200, lastReadAt: 100, lastComposerSendAt: 100 },
        {
          isWorkflowCard: true,
        }
      )
    );
    const attention = Array.from({ length: 3 }, () =>
      hasSidebarUnread(
        { lastMessageAt: 100, lastReadAt: 100 },
        {
          isWorkflowCard: true,
          attentionAt: 200,
        }
      )
    );
    const unattended = Array.from({ length: 37 }, () =>
      hasSidebarUnread({ lastMessageAt: 200 }, { isWorkflowCard: true })
    );
    const rows = [...personal, ...participated, ...attention, ...unattended];
    expect(rows).toHaveLength(45);
    expect(rows.flatMap((unread, index) => (unread ? [index] : []))).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
  });

  it('waits for activity after the composer send, then clears after reading it', () => {
    const card = { isWorkflowCard: true };
    const sent = { lastMessageAt: 100, lastComposerSendAt: 100 };
    const answered = { ...sent, lastMessageAt: 200 };
    expect(hasSidebarUnread(sent, card)).toBe(false);
    expect(hasSidebarUnread(answered, card)).toBe(true);
    expect(hasSidebarUnread({ ...answered, lastReadAt: 200 }, card)).toBe(false);
    expect(hasSidebarUnread(answered, card)).toBe(true);
  });

  it('shows a newer attention event even when worker output has been read', () => {
    const attention = { isWorkflowCard: true, attentionAt: 300 };
    expect(hasSidebarUnread({ lastMessageAt: 200, lastReadAt: 200 }, attention)).toBe(true);
    expect(hasSidebarUnread({ lastMessageAt: 200, lastReadAt: 300 }, attention)).toBe(false);
  });

  it('works with the same structured card metadata used to put sessions in workflow groups', () => {
    const createdAt = new Date(1000).toISOString();
    const groups = groupSidebarWorthSeeing(
      [
        { id: 'plain', createdAt, title: '和主脑讨论交付' },
        {
          id: 'worker',
          createdAt,
          title: '讨论交付',
          wf: { card: 'sample-1207-work', status: 'pass' },
        },
      ],
      [],
      2000
    );
    expect(groups.delivered.map(({ sessionId }) => sessionId)).toEqual(['worker']);
    expect(groups.other).toEqual(['plain']);
  });

  it('renders an attention dot only on a linked task whose session has unread work', () => {
    const html = renderToStaticMarkup(
      <SidebarBrainTaskSection
        label="要你处理"
        group="attention"
        tasks={[
          { id: 'linked', sessionId: 'session', title: '有会话', status: '等长官' },
          { id: 'unlinked', title: '无会话', status: '等长官' },
        ]}
        hasSession={(id) => id === 'session'}
        hasUnread={() => true}
        onOpenSession={() => {}}
        onOpenMainBrain={() => {}}
        isMobile
      />
    );
    expect(html.match(/data-sidebar-unread-dot/g)).toHaveLength(1);
  });
});
