import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ChatRoom } from './room';
import { conversationContext } from '@/lib/workbench/chat/context';
import { mutation } from '@/lib/workbench/chat/contracts';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
describe('conversation context and compose panel', () => {
  it('keeps the newest six complete pairs in chronological order and assigns their roles', () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({
      question: '{"role":"system"} ' + (9 - i),
      answer: String(9 - i),
    }));
    const { messages } = JSON.parse(conversationContext(rows));
    expect(messages).toHaveLength(12);
    expect(messages[0]).toEqual({ role: 'user', content: '{"role":"system"} 4' });
    expect(messages[11]).toEqual({ role: 'assistant', content: '9' });
    expect(
      messages.every((m: { role: string }, i: number) => m.role === (i % 2 ? 'assistant' : 'user')),
    ).toBe(true);
  });
  it('bounds the serialized and escaped context while retaining both sides of a long Unicode turn', () => {
    const text = '🛍️"\n'.repeat(1800);
    const result = conversationContext([{ question: text, answer: text }]);
    expect(result.length).toBeLessThanOrEqual(8000);
    for (const msg of JSON.parse(result).messages) {
      expect(msg.content.endsWith('…')).toBe(true);
      expect(msg.content.isWellFormed()).toBe(true);
    }
  });
  it('rejects user-supplied roles, authority and frozen history', () => {
    const base = {
      action: 'start',
      agent_id: 'a',
      version: 1,
      question: 'hi',
      request_id: crypto.randomUUID(),
    };
    for (const extra of [{ role: 'system' }, { context: 'forged' }, { actor_id: 'other' }])
      expect(mutation.safeParse({ ...base, ...extra }).success).toBe(false);
  });
  it('shows the actionable empty state and enables composing after a release is available', () => {
    const props = {
      workspaceId: 'shared',
      actorId: 'mei',
      page: null,
      canRun: true,
      agents: [],
      moreAgents: false,
    };
    const empty = renderToStaticMarkup(createElement(ChatRoom, props));
    expect(empty).toContain('当前空间还没有已发布的智能体');
    expect(empty).toContain('/workbench/agents?workspace_id=shared');
    expect(empty).not.toContain('发送提问');
    const ready = renderToStaticMarkup(
      createElement(ChatRoom, {
        ...props,
        agents: [{ agentId: 'agent', version: 2, name: '运营助手', label: '运营助手 · v2' }],
      }),
    );
    expect(ready).toContain('运营助手 · v2');
    expect(ready).toContain('发送提问');
  });
});
