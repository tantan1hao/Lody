// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { MobileHomeCommandBar } from '../mobile-home-command';

describe('mobile home command bar', () => {
  it('sits as a light field with no plus button and sends the trimmed sentence', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onSubmit = vi.fn();
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <MobileHomeCommandBar
          value="  看一下发布日期  "
          placeholder="交给主脑…"
          onChange={onChange}
          onSubmit={onSubmit}
        />
      );
    });
    const form = host.querySelector('form')!;
    const input = form.querySelector('input')!;
    expect(form.querySelectorAll('button')).toHaveLength(0);
    expect(input.placeholder).toBe('交给主脑…');
    expect(input.getAttribute('enterKeyHint')).toBe('send');
    expect(form.className).toContain('h-9');
    expect(form.className).toContain('shadow-none');
    await act(async () => {
      form.requestSubmit();
    });
    expect(onSubmit).toHaveBeenCalledWith('看一下发布日期');
    await act(async () => root.unmount());
    host.remove();
  });

  it('does not send an empty sentence', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const onSubmit = vi.fn();
    await act(async () => {
      root.render(
        <MobileHomeCommandBar
          value="   "
          placeholder="交给主脑…"
          onChange={() => {}}
          onSubmit={onSubmit}
        />
      );
    });
    const form = host.querySelector('form')!;
    await act(async () => {
      form.requestSubmit();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    host.remove();
  });
});
