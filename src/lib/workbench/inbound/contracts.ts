import { z } from 'zod';
import { limits } from '@/lib/workbench/agents/contracts';

export const provider = z.enum(['feishu', 'wxwork']);
export type Provider = z.infer<typeof provider>;
export const externalId = z.string().regex(/^[A-Za-z0-9_.:@+-]{1,191}$/);
const opaque = z.string().regex(/^[\x21-\x7e]{1,256}$/);
export const keys = z.strictObject({ token: opaque, encryptKey: opaque });
export type ChannelKeys = z.infer<typeof keys>;
export const registration = z.strictObject({
  action: z.literal('register'),
  provider,
  tenantId: externalId,
  appId: externalId,
  appSecret: opaque.optional(),
  ...keys.shape,
});
export const command = z.discriminatedUnion('action', [
  registration,
  z.strictObject({
    action: z.literal('reply_credentials'),
    channelId: z.uuid(),
    appSecret: opaque.nullable(),
  }),
  z.strictObject({ action: z.literal('acknowledge'), messageId: z.uuid() }),
  z.strictObject({ action: z.literal('rotate'), channelId: z.uuid(), ...keys.shape }),
  z.strictObject({ action: z.literal('toggle'), channelId: z.uuid(), enabled: z.boolean() }),
  z.strictObject({
    action: z.literal('invite'),
    channelId: z.uuid(),
    senderId: externalId,
    roomId: externalId,
    actorId: externalId,
  }),
  z.strictObject({ action: z.literal('activate'), routeId: z.uuid(), chatId: z.uuid() }),
  z.strictObject({ action: z.literal('revoke'), routeId: z.uuid() }),
]);
export type Command = z.infer<typeof command>;
export const question = z
  .string()
  .max(limits.instruction)
  .refine((s) => s.trim().length > 0 && !s.includes('\0') && s.isWellFormed());

export interface Source {
  provider: Provider;
  tenantId: string;
  appId: string;
  keys: ChannelKeys;
}
export type NativeMessage = {
  eventId: string;
  messageId: string;
  senderId: string;
  roomId: string;
  text: string;
};
export type Callback =
  | { kind: 'challenge'; value: string }
  | { kind: 'ignore' }
  | { kind: 'message'; message: NativeMessage };
export type ChannelSummary = {
  id: string;
  provider: Provider;
  tenantId: string;
  appId: string;
  enabled: boolean;
  replyConfigured: boolean;
  verifiedAt: Date | string | null;
};
export type RouteSummary = {
  id: string;
  channelId: string;
  senderId: string;
  roomId: string;
  actorId: string;
  chatId: string | null;
  destination: string;
  state: 'invited' | 'active' | 'revoked';
};
export type MessageSummary = {
  id: string;
  nativeMessageId: string;
  receipt: string | null;
  routeId: string;
  status: string;
  detail: string | null;
  createdAt: Date | string;
};
export interface ChannelDashboard {
  notices: { id: string; messageId?: string; text: string }[];
  manager: boolean;
  actorId: string;
  workspaceId: string;
  channels: ChannelSummary[];
  routes: RouteSummary[];
  recent: MessageSummary[];
  members: { id: string; name: string }[];
  chats: { id: string; title: string }[];
  page: ChannelPage;
  nextRecent: string | null;
  nextNotice: string | null;
}

export interface ChannelPage {
  notice_id?: string;
  channel_id?: string;
  recent_before?: string;
  notice_before?: string;
}
