import { createHash } from 'node:crypto';
import { prisma } from '@/lib/db/client';
import { decrypt, encrypt, isCurrentEncryptionFormat } from '@/lib/crypto';
import { recheckWorkbenchActor, WorkbenchProblem, type WorkbenchAccess } from '../access';
import { pushEndpoint, vapidConfig, wakeDevice } from './transport';

type EventRow = {
  id: bigint;
  workspace_id: string;
  subject_id: string;
  kind: 'image' | 'failure' | 'clarification';
};
type WakeRow = {
  event_id: bigint;
  ttl_seconds: number;
  session_id: string;
  device_key: string;
  subject_id: string;
  kind: EventRow['kind'];
  workspace_id: string;
  actor_id: string;
  endpoint_ciphertext: string;
};
const labels = { image: '商品图片已完成', failure: '助手任务运行失败', clarification: '助手需要你补充信息' };
const deviceId = (endpoint: string) => createHash('sha256').update(pushEndpoint(endpoint).href).digest('hex');

async function allowed(workspace: string, actor: string, subject: string, kind: EventRow['kind']) {
  try {
    await recheckWorkbenchActor(workspace, actor, 'read');
    const rows = kind === 'image'
      ? await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_image_plans WHERE workspace_id=${workspace} AND actor_id=${actor} AND id=${subject}`
      : await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_chats WHERE workspace_id=${workspace} AND actor_id=${actor} AND id=${subject}`;
    return rows.length === 1;
  } catch (error) {
    if (error instanceof WorkbenchProblem && [403, 404].includes(error.status)) return false;
    throw error;
  }
}

export async function deviceCommand(
  scope: WorkbenchAccess,
  command: 'enable' | 'disable' | 'status' | 'pending' | 'ack',
  endpoint: string,
  ids: string[] = [],
) {
  const id = deviceId(endpoint);
  if (command === 'enable') {
    if (!vapidConfig()) throw new WorkbenchProblem(503, '管理员尚未启用设备通知。');
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${scope.actorId}, 143))`;
      await tx.$executeRaw`DELETE FROM workbench_push_devices d USING auth_sessions s
        WHERE d.actor_id=${scope.actorId} AND s.id=d.session_id
          AND (s.expires_at <= (now() AT TIME ZONE 'UTC') OR s.impersonated_by IS NOT NULL)`;
      const [devices] = await tx.$queryRaw<
        { total: bigint }[]
      >`SELECT count(*) AS total FROM workbench_push_devices
        WHERE actor_id=${scope.actorId} AND id<>${id}`;
      if (devices.total >= BigInt(12))
        throw new WorkbenchProblem(409, '此账号已开启 12 台设备，请先关闭一台设备的通知。');
      const count =
        await tx.$executeRaw`INSERT INTO workbench_push_devices(id,actor_id,session_id,endpoint_ciphertext)
        SELECT ${id},s.user_id,s.id,${encrypt(endpoint)} FROM auth_sessions s WHERE s.id=${scope.sessionId}
          AND s.user_id=${scope.actorId} AND s.expires_at > (now() AT TIME ZONE 'UTC') AND s.impersonated_by IS NULL
        ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, endpoint_ciphertext=excluded.endpoint_ciphertext
        WHERE workbench_push_devices.actor_id=excluded.actor_id`;
      if (!count) throw new WorkbenchProblem(409, '请重新订阅此设备。');
    });
    return { enabled: true };
  }
  if (command === 'disable') {
    await prisma.$executeRaw`DELETE FROM workbench_push_devices WHERE id=${id} AND actor_id=${scope.actorId} AND session_id=${scope.sessionId}`;
    return { enabled: false };
  }
  const devices = await prisma.$queryRaw<{ id: string }[]>`SELECT d.id FROM workbench_push_devices d
    JOIN auth_sessions s ON s.id=d.session_id AND s.user_id=d.actor_id
    WHERE d.id=${id} AND d.actor_id=${scope.actorId} AND d.session_id=${scope.sessionId}
      AND s.expires_at > (now() AT TIME ZONE 'UTC') AND s.impersonated_by IS NULL`;
  if (command === 'status') return { enabled: devices.length === 1 };
  if (!devices.length) throw new WorkbenchProblem(404, '请在当前账号重新开启设备通知。');
  if (command === 'ack') {
    await prisma.$executeRaw`DELETE FROM workbench_push_events e USING workbench_push_devices d
      WHERE e.device_id=d.id AND d.id=${id} AND d.session_id=${scope.sessionId} AND e.id=ANY(${ids.map((value) => BigInt(value))}::bigint[])`;
    return { accepted: true };
  }
  const rows = await prisma.$queryRaw<
    EventRow[]
  >`SELECT e.id,e.workspace_id,e.subject_id,e.kind FROM workbench_push_events e
    JOIN workbench_push_devices d ON e.device_id=d.id WHERE d.id=${id} AND d.session_id=${scope.sessionId}
      AND e.created_at>now()-interval '1 day' ORDER BY e.id LIMIT 32`;
  const items = [];
  for (const row of rows) {
    if (!(await allowed(row.workspace_id, scope.actorId, row.subject_id, row.kind))) {
      await prisma.$executeRaw`DELETE FROM workbench_push_events WHERE id=${row.id} AND device_id=${id}`;
      continue;
    }
    const image = row.kind === 'image';
    const params = new URLSearchParams({
      workspace_id: row.workspace_id,
      [image ? 'plan_id' : 'chat_id']: row.subject_id,
    });
    items.push({
      id: String(row.id),
      title: labels[row.kind],
      url: '/workbench/' + (image ? 'images?' : 'chat?') + params,
    });
  }
  return { items };
}

export async function tickDeviceNotifications() {
  const config = vapidConfig();
  if (!config) return;
  await prisma.$executeRaw`DELETE FROM workbench_push_events WHERE created_at < now()-interval '1 day'`;
  // A wake carries no payload. Claim one device and coalesce its due events; the service worker
  // acknowledges each displayed event independently. An interrupted sender leaves a bounded lease.
  const rows = await prisma.$queryRaw<WakeRow[]>`
    WITH device AS (
      SELECT d.id,d.session_id,d.actor_id,d.endpoint_ciphertext FROM workbench_push_events e
      JOIN workbench_push_devices d ON d.id=e.device_id
      JOIN auth_sessions s ON s.id=d.session_id AND s.user_id=d.actor_id
      WHERE e.next_at<=now() AND e.created_at>now()-interval '1 day'
        AND s.expires_at > (now() AT TIME ZONE 'UTC') AND s.impersonated_by IS NULL
      ORDER BY e.next_at,e.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED
    ), due AS (
      SELECT e.id FROM workbench_push_events e JOIN device d ON d.id=e.device_id
      WHERE e.next_at<=now() AND e.created_at>now()-interval '1 day'
      ORDER BY e.next_at,e.id LIMIT 32
    ), claimed AS (
      UPDATE workbench_push_events e SET attempts=attempts+1,
        next_at=now()+interval '1 minute' * LEAST(attempts+1,60)
      FROM due WHERE e.id=due.id AND e.next_at<=now() RETURNING e.*
    )
    SELECT e.id AS event_id,e.workspace_id,e.subject_id,e.kind,d.id AS device_key,d.session_id,
      d.actor_id,d.endpoint_ciphertext,
      ceil(extract(epoch FROM e.created_at+interval '1 day'-now()))::int AS ttl_seconds
    FROM claimed e JOIN device d ON d.id=e.device_id`;
  const allowedRows: WakeRow[] = [];
  for (const row of rows) {
    if (await allowed(row.workspace_id, row.actor_id, row.subject_id, row.kind)) allowedRows.push(row);
    else await prisma.$executeRaw`DELETE FROM workbench_push_events WHERE id=${row.event_id}`;
  }
  const device = allowedRows[0];
  if (!device) return;
  if (!isCurrentEncryptionFormat(device.endpoint_ciphertext)) throw new Error('无效的设备订阅密文格式。');
  const endpoint = decrypt(device.endpoint_ciphertext);
  if (deviceId(endpoint) !== device.device_key) throw new Error('设备订阅密文与设备标识不符。');
  const ttl = Math.min(86400, Math.max(...allowedRows.map((row) => row.ttl_seconds)));
  const status = await wakeDevice(endpoint, config, fetch, ttl);
  if (status === 404 || status === 410) {
    await prisma.$executeRaw`DELETE FROM workbench_push_devices WHERE id=${device.device_key}
      AND session_id=${device.session_id} AND endpoint_ciphertext=${device.endpoint_ciphertext}`;
  } else if (status >= 200 && status < 300) {
    // A provider acceptance is not a display ACK. Keep the rows until ack/expiry and retry
    // a lost wake hourly. A newly queued event can still wake this device immediately.
    await prisma.$executeRaw`UPDATE workbench_push_events
      SET next_at=least(created_at+interval '1 day',now()+interval '1 hour')
      WHERE device_id=${device.device_key} AND id=ANY(${allowedRows.map((row) => row.event_id)}::bigint[])`;
  } else {
    throw new Error('设备推送服务暂未接收通知。');
  }
}
