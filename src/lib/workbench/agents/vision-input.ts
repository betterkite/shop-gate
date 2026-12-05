import type { PiAgentModelRequest } from '@/lib/agent/types';

type ImageInput =
  | { mode: 'thumbnails'; images: { id: string; jpeg: string }[] }
  | { mode: 'text_route' | 'cost_limit' };

// Only the locally prepared attempt carries this value. Symbols survive transport-side
// object spread, but never serialize into event history, prompts or usage metadata.
const vision = Symbol('authorized turn thumbnails');
type WithImages = PiAgentModelRequest & { [vision]?: ImageInput };

export function withImageInput(request: PiAgentModelRequest, input: ImageInput): PiAgentModelRequest {
  const prepared: WithImages = { ...request, [vision]: input };
  if (input.mode !== 'thumbnails') {
    const reason = input.mode === 'text_route' ? '当前执行模型未启用识图。' : '当前金额限额仅覆盖文本。';
    prepared.messages = [
      {
        role: 'system',
        content: reason + '本次只提供图片参考编号与尺寸。需要判断画面时，请向用户说明这一限制。',
      },
      ...request.messages,
    ];
  }
  return prepared;
}

export function imageInputMode(request: PiAgentModelRequest) {
  return (request as WithImages)[vision]?.mode;
}

export function requestThumbnails(request: PiAgentModelRequest) {
  const input = (request as WithImages)[vision];
  return input?.mode === 'thumbnails' ? input.images : [];
}
