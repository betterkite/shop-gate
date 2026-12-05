import { read, write } from '@/lib/workbench/studio/http';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export function GET(request: Request) {
  return read(request);
}
export function POST(request: Request) {
  return write(request);
}
