import { scoped } from '@/app/api/workbench/connections/request';
import { workbenchError, WorkbenchProblem } from '@/lib/workbench/access';
import { chatFileChoices, saveChatFile } from '@/lib/workbench/chat/files';
import { maxChatFileBytes } from '@/lib/workbench/chat/file-contracts';
import { readLimited } from '@/lib/workbench/images/bytes';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(req: Request) {
  try {
    return Response.json({ files: await chatFileChoices(await scoped(req, 'read')) }, { headers });
  } catch (error) {
    return workbenchError(error);
  }
}

export async function POST(req: Request) {
  try {
    const scope = await scoped(req, 'run');
    let name;
    try {
      name = decodeURIComponent(req.headers.get('x-chat-filename') ?? '');
    } catch {
      throw new WorkbenchProblem(422, '文件名无效。');
    }
    const bytes = await readLimited(req.body, maxChatFileBytes);
    return Response.json(await saveChatFile(scope, name, bytes, req.signal), { status: 201, headers });
  } catch (error) {
    return workbenchError(error);
  }
}
