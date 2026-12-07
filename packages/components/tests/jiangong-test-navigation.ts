import { act } from 'react';

export async function openJiangongBrainTab(container: ParentNode) {
  const tab = [
    ...container.querySelectorAll<HTMLButtonElement>('[data-jg-project-tabs] button'),
  ].find((button) => button.textContent?.trim() === '主脑');
  if (!tab) throw new Error('Missing 主脑 tab');
  await act(async () => tab.click());
}
