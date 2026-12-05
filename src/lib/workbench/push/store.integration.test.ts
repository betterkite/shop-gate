import { createDecipheriv, generateKeyPairSync, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../scripts/checks/isolated-postgres.mjs';
let deviceCommand: typeof import('./store').deviceCommand;
let tickDeviceNotifications: typeof import('./store').tickDeviceNotifications;

let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return db;
  },
}));
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));

describe.runIf(process.env.SHOPGATE_CHAT_TEST_POSTGRES === '1')(
  'device enrollment and notification queue',
  () => {
    let cluster: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    const actorId = randomUUID(),
      sessionId = randomUUID(),
      workspaceId = 'account:' + actorId;
    const scope = { actorId, sessionId, workspaceId };
    const endpoint = 'https://fcm.googleapis.com/fcm/send/' + randomUUID();
    beforeAll(async () => {
      cluster = await openWorkbenchDatabase('product');
      db = new PrismaClient({ datasourceUrl: cluster.url });
      const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
      vi.stubEnv('SHOPGATE_WEB_PUSH_PRIVATE_KEY', key.export({ format: 'pem', type: 'pkcs8' }).toString());
      vi.stubEnv('SHOPGATE_WEB_PUSH_CONTACT', 'mailto:owner@example.invalid');
      vi.stubEnv('ENCRYPTION_KEY', '17'.repeat(32));
      vi.resetModules();
      ({ deviceCommand, tickDeviceNotifications } = await import('./store'));
      await db.authUser.create({
        data: { id: actorId, role: 'admin', name: 'Test', email: actorId + '@example.invalid' },
      });
      await db.authSession.create({
        data: {
          id: sessionId,
          userId: actorId,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 300_000),
        },
      });
    }, 60_000);
    afterEach(() => { vi.unstubAllGlobals(); });
    afterAll(async () => {
      await db?.$disconnect();
      await cluster?.close();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    it('only wakes enrolled devices and rechecks workspace access before showing messages', async () => {
      await expect(deviceCommand(scope, 'enable', endpoint)).resolves.toEqual({ enabled: true });
      await expect(deviceCommand(scope, 'enable', endpoint)).resolves.toEqual({ enabled: true });
      await expect(
        deviceCommand({ ...scope, sessionId: randomUUID() }, 'pending', endpoint),
      ).rejects.toMatchObject({ status: 404 });
      const chat = randomUUID(),
        turn = randomUUID();
      await db.$executeRaw`INSERT INTO workbench_chats(workspace_id,actor_id,id,agent_id,version,agent_name,title)
      VALUES (${workspaceId},${actorId},${chat},'agent',1,'assistant','private title')`;
      await db.$executeRaw`INSERT INTO workbench_chat_turns(id,workspace_id,actor_id,chat_id,seq,request_id,question,context)
      VALUES (${turn},${workspaceId},${actorId},${chat},1,${randomUUID()},'private question','')`;
      await db.$executeRaw`INSERT INTO workbench_chat_events(turn_id,round,payload) VALUES (${turn},0,'{"type":"clarification"}')`;
      await db.$executeRaw`UPDATE workbench_chat_turns SET status='failed',finished_at=now(),error='fixture' WHERE id=${turn}`;
      await db.$executeRaw`INSERT INTO workbench_push_events(device_id,workspace_id,kind,subject_id,source_id)
      SELECT id,'account:other','failure','hidden','denied' FROM workbench_push_devices WHERE actor_id=${actorId}`;
      const plan = randomUUID();
      await db.$executeRaw`INSERT INTO workbench_image_plans(id,workspace_id,actor_id,series_id,purpose,instructions,prompt,
      size,reference_ids,model,estimate_cents,cap_cents) VALUES
      (${plan},${workspaceId},${actorId},${randomUUID()},'listing','','','1024x1024',ARRAY[]::text[],'fixture',0,1)`;
      await db.$executeRaw`UPDATE workbench_image_plans SET state='complete',confirmed_at=now(),version=1,result=decode('00','hex') WHERE id=${plan}`;
      const transport = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => new Response(null, { status: 201 }));
      vi.stubGlobal('fetch', transport);
      await Promise.all([tickDeviceNotifications(), tickDeviceNotifications()]);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(String(transport.mock.calls[0][0])).toBe(endpoint);
      const ttl = Number(new Headers(transport.mock.calls[0][1]?.headers).get('TTL'));
      expect(ttl).toBeGreaterThan(23 * 3600);
      expect(ttl).toBeLessThanOrEqual(86400);
      await tickDeviceNotifications();
      expect(transport).toHaveBeenCalledTimes(1);
      // Simulate an offline device with five unacknowledged attempts, including pre-upgrade rows.
      await db.$executeRaw`UPDATE workbench_push_events SET created_at=now()-interval '31 minutes',
        attempts=5,next_at=now()-interval '1 second' WHERE workspace_id=${workspaceId}`;
      await tickDeviceNotifications();
      expect(transport).toHaveBeenCalledTimes(2);
      const remaining = Number(new Headers(transport.mock.calls[1][1]?.headers).get('TTL'));
      expect(remaining).toBeGreaterThan(23 * 3600);
      expect(remaining).toBeLessThan(86400 - 30 * 60);
      const result = await deviceCommand(scope, 'pending', endpoint);
      expect(result.items?.map((item) => item.title)).toEqual([
        '助手需要你补充信息',
        '助手任务运行失败',
        '商品图片已完成',
      ]);
      expect(result.items?.at(-1)?.url).toContain('plan_id=' + plan);
      expect(JSON.stringify(result)).not.toContain('private');
      await deviceCommand(
        scope,
        'ack',
        endpoint,
        result.items!.map((item) => item.id),
      );
      expect(await deviceCommand(scope, 'pending', endpoint)).toEqual({ items: [] });
      expect(await deviceCommand(scope, 'disable', endpoint)).toEqual({ enabled: false });
      await expect(deviceCommand(scope, 'pending', endpoint)).rejects.toMatchObject({ status: 404 });
      await deviceCommand(scope, 'enable', endpoint);
      await db.authSession.delete({ where: { id: sessionId } });
      await expect(deviceCommand(scope, 'pending', endpoint)).rejects.toMatchObject({ status: 404 });
    });

    async function newSession() {
      const session = await db.authSession.create({ data: { id: randomUUID(), userId: actorId,
        token: randomUUID(), expiresAt: new Date(Date.now() + 3600000) } });
      return { ...scope, sessionId: session.id };
    }

    it('frees all expired device slots without revoking a live session', async () => {
      const previous = await newSession();
      const current = await newSession();
      for (let i = 0; i < 12; i++) await deviceCommand(previous, 'enable', endpoint + '/' + i);
      await expect(deviceCommand(current, 'enable', endpoint)).rejects.toMatchObject({ status: 409 });
      await db.authSession.update({ where: { id: previous.sessionId }, data: { expiresAt: new Date(0) } });
      expect(await deviceCommand(previous, 'status', endpoint + '/0')).toEqual({ enabled: false });
      expect(await deviceCommand(current, 'enable', endpoint)).toEqual({ enabled: true });
      const remaining = await db.$queryRaw<{ session_id: string }[]>`SELECT session_id FROM workbench_push_devices
        WHERE actor_id=${actorId}`;
      expect(remaining).toEqual([{ session_id: current.sessionId }]);
      await db.authSession.deleteMany({ where: { id: { in: [current.sessionId, previous.sessionId] } } });
    });

    it('requires an authenticated endpoint under the deployment key and removes a gone subscription', async () => {
      const current = await newSession();
      await deviceCommand(current, 'enable', endpoint);
      const [device] = await db.$queryRaw<{ id: string; ciphertext: string }[]>`SELECT id,
        endpoint_ciphertext AS ciphertext FROM workbench_push_devices WHERE session_id=${current.sessionId}`;
      expect(device.ciphertext).not.toContain(endpoint);
      const [version, iv, tag, payload] = device.ciphertext.split(':');
      expect(version).toBe('v2');
      const cipher = createDecipheriv('aes-256-gcm', Buffer.alloc(32, 0x17), Buffer.from(iv, 'hex'));
      cipher.setAuthTag(Buffer.from(tag, 'hex'));
      expect(Buffer.concat([cipher.update(Buffer.from(payload, 'hex')), cipher.final()]).toString()).toBe(endpoint);
      const badTag = Buffer.from(tag, 'hex');
      badTag[0] ^= 1;
      const damaged = [version, iv, badTag.toString('hex'), payload].join(':');
      await db.$executeRaw`UPDATE workbench_push_devices SET endpoint_ciphertext=${damaged} WHERE id=${device.id}`;
      const chat = randomUUID();
      await db.$executeRaw`INSERT INTO workbench_chats(workspace_id,actor_id,id,agent_id,version,agent_name,title)
        VALUES (${workspaceId},${actorId},${chat},'agent',1,'assistant','private')`;
      await db.$executeRaw`INSERT INTO workbench_push_events(device_id,workspace_id,kind,subject_id,source_id)
        VALUES (${device.id},${workspaceId},'failure',${chat},${randomUUID()})`;
      const transport = vi.fn(async () => new Response(null, { status: 410 }));
      vi.stubGlobal('fetch', transport);
      await expect(tickDeviceNotifications()).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
      await deviceCommand(current, 'enable', endpoint);
      await db.$executeRaw`UPDATE workbench_push_events SET next_at=now() WHERE device_id=${device.id}`;
      await tickDeviceNotifications();
      expect(transport).toHaveBeenCalledTimes(1);
      expect(await deviceCommand(current, 'status', endpoint)).toEqual({ enabled: false });
      expect(await db.$queryRaw`SELECT id FROM workbench_push_events WHERE device_id=${device.id}`).toEqual([]);
      await db.authSession.delete({ where: { id: current.sessionId } });
    });
  },
);
