import type { ReactNode } from 'react';
import { Suspense } from 'react';
import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { requireWorkbenchAccess, WorkbenchProblem } from '@/lib/workbench/access';
import { AuthorizationError } from '@/lib/auth/authorization';
import { WorkbenchShell } from '@/components/workbench/WorkbenchShell';

export const metadata = { title: 'Agent 工作台 · Shop Gate' };
export const dynamic = 'force-dynamic';

export default async function WorkbenchLayout({ children }: { children: ReactNode }) {
  try {
    await requireWorkbenchAccess(await headers(), undefined, 'read');
  } catch (error) {
    if (error instanceof AuthorizationError && error.status === 401) redirect('/login?next=%2Fworkbench');
    if ((error instanceof AuthorizationError || error instanceof WorkbenchProblem) && error.status === 403) {
      return (
        <main className="mx-auto max-w-xl space-y-4 p-8">
          <h1 className="text-xl font-semibold">当前账号无法打开 Agent 工作台</h1>
          <p>如需使用，请联系负责人核对账号状态和工作台权限。</p>
          <Link href="/" className="text-primary underline">
            返回经营工作台
          </Link>
        </main>
      );
    }
    throw error;
  }
  return (
    <Suspense
      fallback={
        <p className="p-6" role="status">
          正在打开工作空间…
        </p>
      }
    >
      <WorkbenchShell>{children}</WorkbenchShell>
    </Suspense>
  );
}
