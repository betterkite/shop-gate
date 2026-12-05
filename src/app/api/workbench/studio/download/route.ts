import { read } from '@/lib/workbench/studio/http';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export function GET(request: Request) {
  return read(request, true);
}
