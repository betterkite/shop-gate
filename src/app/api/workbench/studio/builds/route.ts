import { listBuilds, submitBuild } from '@/lib/workbench/studio/build-http';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const GET = listBuilds;
export const POST = submitBuild;
