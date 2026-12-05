import { describe, expect, it } from 'vitest';
import { publishedNodes } from './design';
import type { FlowNode } from './types';

const review = (id: string, dependsOn: string[] = []): FlowNode => ({ kind: 'review', id, name: id, dependsOn, instruction: '复核', assignee: '' });
const artifact = (dependsOn: string[]): FlowNode => ({ kind: 'artifact', id: 'result', name: '成果', dependsOn });
const validate = (...nodes: FlowNode[]) => publishedNodes({ name: '任务', nodes });

describe('published DAG', () => {
  it('normalizes node and dependency order independently of editing order', () => {
    expect(validate(artifact(['b','a']), review('b'), review('a')))
      .toEqual([review('a'),review('b'),artifact(['a','b'])]);
  });
  it('detects cycles, including self-references', () => {
    expect(() => validate(review('a',['b']), review('b',['a']), artifact(['a']))).toThrow('循环依赖');
    expect(() => validate(review('a',['a']), artifact(['a']))).toThrow('循环依赖');
  });
  it('rejects missing references, duplicate edges and disconnected outputs', () => {
    expect(() => validate(artifact(['x']))).toThrow('不存在');
    expect(() => validate(review('a'),artifact(['a','a']))).toThrow('重复');
    expect(() => validate(review('a'),artifact([]))).toThrow('汇入');
    expect(() => validate(review('a'),review('a'),artifact(['a']))).toThrow('唯一');
  });
});
