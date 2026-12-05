import { expect, it } from 'vitest';
import { mcpArguments, type Argument } from './mcp-arguments';
const fields: Argument[] = [
  { name: 'site', type: 'string', choices: ['US', 'UK'], required: true },
  { name: 'days', type: 'integer', required: true },
];
const remote = {
  type: 'object',
  properties: { site: { type: 'string' }, days: { type: 'integer' } },
  required: ['site', 'days'],
};
it('accepts only explicitly granted operation fields and verifies the remote contract before sending', () => {
  expect(mcpArguments(fields, remote, '{"site":"US","days":7}')).toEqual({ site: 'US', days: 7 });
  for (const input of [
    '{"site":"CN","days":7}',
    '{"site":"US","days":1.5}',
    '{"site":"US","days":3,"query":"extra"}',
    '{}',
  ])
    expect(() => mcpArguments(fields, remote, input)).toThrow();
  expect(() => mcpArguments(fields, { ...remote, required: [...remote.required, 'newField'] })).toThrow();
});
