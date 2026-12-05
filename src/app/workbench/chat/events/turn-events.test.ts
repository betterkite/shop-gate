import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ChatEvent } from '@/lib/workbench/chat/events/contracts';
import { TurnEvents } from './turn-events';
import { useTurnFeed } from './use-turn-feed';

vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('./use-turn-feed', () => ({ useTurnFeed: vi.fn() }));

function replay(events: ChatEvent[], more = false) {
  vi.mocked(useTurnFeed).mockReturnValue({
    entries: events.map((payload, index) => ({
      id: String(index + 1), round: 0, payload, at: '2026-12-05T00:00:00Z',
    })),
    state: { agentId: 'agent', version: 2, more, status: 'completed', waiting: false },
    setState: vi.fn(),
    reconnecting: false,
  });
  const at = new Date('2026-12-05T00:00:00Z');
  return renderToStaticMarkup(createElement(TurnEvents, {
    ws: 'team', actorId: 'member', chatId: 'chat', canRun: false,
    turn: { id: 'turn', seq: 1, status: 'completed', answer: null, error: null, question: '任务', createdAt: at, finishedAt: at },
  }));
}

describe('private turn Skill replay', () => {
  it('renders the verified archive identity and the selected library version', () => {
    const digest = 'a'.repeat(64);
    const html = replay([{ type: 'skills_loaded', skills: [{
      id: 'skill-commerce-metrics', skillId: 'commerce-metrics', version: 1002000, versionLabel: '1.2.0', digest,
    }] }]);
    expect(html).toContain('信息');
    expect(html).toContain('skill-commerce-metrics');
    expect(html).toContain('v1.2.0');
    expect(html).toContain(digest);
    expect(html).not.toContain('无历史记录');
  });

  it('distinguishes a recorded empty load from an old turn after the last page arrives', () => {
    const empty = replay([{ type: 'skills_loaded', skills: [] }]);
    expect(empty).toContain('本次执行未装载技能');
    expect(empty).not.toContain('无历史记录');
    expect(replay([])).toContain('无历史记录');
    const historical: ChatEvent = { type: 'outcome', sha256: 'b'.repeat(64) };
    expect(replay([historical])).toContain('无历史记录');
    expect(replay([historical], true)).not.toContain('无历史记录');
  });
});
