import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { bindConnection } from '@/lib/workbench/connections/store';
import { readConnection } from '@/lib/workbench/connections/runtime';
import {
  defaultForOperation,
  environmentChat,
  environmentDefault,
  listInstances,
  saveEnvironmentDefault,
  stopInstance,
  monitorInstance,
  reapEnvironmentInstances,
} from '@/lib/workbench/environments/instances';

const storage = vi.hoisted(() => ({}) as { db: PrismaClient });
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return storage.db;
  },
}));
describe.runIf(process.env.SHOPGATE_CONNECTIONS_TEST_POSTGRES === '1')(
  'authorized environment instances in PostgreSQL',
  () => {
    let db: PrismaClient, cluster: Awaited<ReturnType<typeof openWorkbenchDatabase>>, root: string;
    const a = { workspaceId: 'alpha', actorId: 'owner' },
      b = { workspaceId: 'beta', actorId: 'other' };
    let first: string, second: string, beta: string;
    beforeAll(async () => {
      cluster = await openWorkbenchDatabase(
        ['20261204010300_workbench_connections', '20261206014100_workbench_environment_instances'],
        { legacy: true },
      );
      db = storage.db = new PrismaClient({ datasourceUrl: cluster.url });
      root = await mkdtemp(join(tmpdir(), 'wb-instance-'));
      const runners = [];
      for (const [ws, id] of [
        ['alpha', 'first'],
        ['alpha', 'second'],
        ['beta', 'third'],
      ]) {
        const { mkdir } = await import('node:fs/promises');
        await mkdir(join(root, id));
        await writeFile(join(root, id, 'orders.csv'), 'sku,qty\nbox,7\n');
        runners.push({ kind: 'local', id, label: id, workspaceIds: [ws], readDirectory: join(root, id) });
      }
      vi.stubEnv('SHOPGATE_WORKBENCH_RUNNERS', JSON.stringify(runners));
      vi.stubEnv('SHOPGATE_WORKBENCH_CONNECTIONS', '');
      for (const s of [a, b]) {
        await db.authUser.create({
          data: { id: s.actorId, name: s.actorId, role: 'admin', email: s.actorId + '@example.invalid' },
        });
        await db.project.create({ data: { id: s.workspaceId, name: s.workspaceId, ownerId: s.actorId } });
      }
      first = (await bindConnection('alpha', 'owner', 'runtime:first')).id;
      second = (await bindConnection('alpha', 'owner', 'runtime:second')).id;
      beta = (await bindConnection('beta', 'other', 'runtime:third')).id;
    }, 60_000);
    afterAll(async () => {
      vi.unstubAllEnvs();
      await db?.$disconnect();
      await cluster?.close();
      if (root) await rm(root, { recursive: true, force: true });
    });

    it('freezes a real local read to its connection and private chat, and rejects revoked or foreign defaults', async () => {
      await expect(saveEnvironmentDefault(a, beta, 0)).rejects.toMatchObject({ status: 404 });
      await expect(saveEnvironmentDefault({ ...a, actorId: b.actorId }, first, 0)).rejects.toMatchObject({
        status: 403,
      });
      await saveEnvironmentDefault(a, first, 0);
      await saveEnvironmentDefault(b, beta, 0);
      const operationId = randomUUID(),
        chatId = randomUUID();
      const connectionId = await defaultForOperation(a, operationId);
      const params = {
        ...a,
        connectionId,
        operationId,
        signal: AbortSignal.timeout(5000),
        input: JSON.stringify({ action: 'profile_file', file: 'orders.csv' }),
      };
      const result = await environmentChat.run({ ...a, chatId }, () => readConnection(params));
      expect(JSON.parse(result.text)).toMatchObject({
        rows: 1,
        columns: [{ name: 'sku' }, { name: 'qty', min: 7, max: 7 }],
      });
      const [instance] = await listInstances(a, chatId);
      expect(instance).toMatchObject({ label: 'first', kind: 'local', status: 'succeeded', chatId });
      expect(instance.ended).toBeInstanceOf(Date);
      expect(await listInstances(b, chatId)).toEqual([]);
      await expect(stopInstance(b, instance.id)).rejects.toMatchObject({ status: 404 });
      await saveEnvironmentDefault(a, second, 1);
      expect(await defaultForOperation(a, operationId)).toBe(first);
      expect(await defaultForOperation(a, randomUUID())).toBe(second);
      expect((await environmentDefault(b.workspaceId)).id).toBe(beta);
      await expect(saveEnvironmentDefault(a, first, 1)).rejects.toMatchObject({ status: 409 });
      expect(await readConnection(params)).toEqual(result);
      await db.$executeRaw`UPDATE workbench_connections SET enabled=false WHERE workspace_id='alpha' AND id=${first}`;
      await expect(readConnection({ ...params, operationId: randomUUID() })).rejects.toMatchObject({
        code: 'BINDING_DISABLED',
      });
    });

    it('stops exactly one running helper and fences abandoned instances without a success receipt', async () => {
      const create = async () => {
        const id = randomUUID();
        await db.$executeRaw`INSERT INTO workbench_connection_operations
        (id,workspace_id,connection_id,actor_id,operation_id,input_hash,kind,status)
        VALUES (${id},'beta',${beta},'other',${randomUUID()},'fixture','read','pending')`;
        await db.$executeRaw`INSERT INTO workbench_environment_instances(id,workspace_id,connection_id,actor_id,environment_label,runner_kind,runner_revision)
        VALUES (${id},'beta',${beta},'other','third','local','fixture')`;
        return id;
      };
      const id = await create(),
        neighbor = await create();
      let enter!: () => void;
      const started = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const running = monitorInstance(
        id,
        AbortSignal.timeout(4000),
        (signal) =>
          new Promise<void>((_, reject) => {
            enter();
            signal.addEventListener('abort', () => reject(Error('fixture aborted')), { once: true });
          }),
      );
      const rejected = expect(running).rejects.toThrow('fixture aborted');
      await started;
      expect(await stopInstance(b, id)).toEqual({ status: 'stopping' });
      expect(await stopInstance(b, id)).toEqual({ status: 'stopping' });
      await rejected;
      await db.$executeRaw`UPDATE workbench_environment_instances SET expires_at=now()-interval '20 seconds' WHERE id=${id}`;
      await reapEnvironmentInstances();
      const rows = await listInstances(b);
      expect(rows.find((r) => r.id === id)?.status).toBe('unconfirmed');
      expect(rows.find((r) => r.id === neighbor)?.status).toBe('running');
      expect(await stopInstance(b, id)).toEqual({ status: 'unconfirmed' });
    });
  },
);
