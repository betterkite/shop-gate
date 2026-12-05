import { githubLogin } from '@/lib/auth/github-config';
import { GithubAccount } from '@/components/auth/GithubAccount';
import { prisma } from '@/lib/db/client';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import AccountSecurityClient from './AccountSecurityClient';
import { getAuthSession } from '@/lib/auth/access';
import { getProjectAuthConfig } from '@/lib/config/auth';

export default async function AccountSecurityPage({
  searchParams,
}: {
  searchParams: Promise<{ required?: string }>;
}) {
  if (!getProjectAuthConfig().enabled) redirect('/');
  const session = await getAuthSession(await headers());
  if (!session) redirect('/login?next=/account/security');
  const query = await searchParams;
  const enabled=Boolean(githubLogin()) && query.required!=='1' && !session.user.mustChangePassword && !session.session.impersonatedBy;
  const account=enabled?await prisma.authAccount.findFirst({where:{userId:session.user.id,providerId:'github'},select:{id:true}}):null;
  return <><AccountSecurityClient required={query.required === '1'} />
    {enabled && <section className="mx-auto mb-10 max-w-3xl space-y-3 rounded-xl border bg-card p-5">
      <h2 className="text-lg font-semibold">关联登录账号</h2><p className="text-sm text-muted-foreground">关联后，可在登录页使用同一 GitHub 账号进入 Shop Gate。</p>
      <GithubAccount mode={account?'disconnect':'connect'} accountId={account?.id}/></section>}</>;

}
