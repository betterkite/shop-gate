export function wecomDirectUser(id: string) {
  return /^[A-Za-z0-9_.@+-]{1,64}$/.test(id) && id.toLowerCase() !== '@all';
}

export function wecomAgentId(id: string) {
  return /^[1-9][0-9]{0,9}$/.test(id) && Number(id) <= 2147483647;
}

export const feishuMessageId = /^[A-Za-z0-9_-]{1,191}$/;
