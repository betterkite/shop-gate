'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import {
  Activity,
  Inbox,
  Image as ImageIcon,
  PanelsTopLeft,
  Radio,
  LibraryBig,
  ClipboardCheck,
  FolderOpen,
  MessagesSquare,
  ArrowLeft,
  Blocks,
  BookOpen,
  Bot,
  CalendarClock,
  ChartNoAxesCombined,
  ChevronRight,
  Layers3,
  Workflow,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { WorkspaceRoutes } from './navigation-access';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { AuthUserMenu } from '@/components/auth/AuthUserMenu';
import { workbenchHref, workbenchSections } from '@/lib/workbench/navigation';

const icons = {
  '/workbench': Layers3,
  '/workbench/inbox': Inbox,
  '/workbench/images': ImageIcon,
  '/workbench/studio': PanelsTopLeft,
  '/workbench/channels': Radio,
  '/workbench/knowledge-sync': LibraryBig,
  '/workbench/chat': MessagesSquare,
  '/workbench/flows': Workflow,
  '/workbench/projects': FolderOpen,
  '/workbench/boards': ChartNoAxesCombined,
  '/workbench/marketplace': ChartNoAxesCombined,
  '/workbench/agents': Bot,
  '/workbench/automation': CalendarClock,
  '/workbench/hooks': Workflow,
  '/workbench/model-connections': Bot,
  '/workbench/environments': Blocks,
  '/workbench/files': FolderOpen,
  '/workbench/connections': Blocks,
  '/workbench/library': BookOpen,
  '/workbench/evaluations': ClipboardCheck,
  '/workbench/governance': ClipboardCheck,
  '/workbench/activity': Activity,
};
export function WorkbenchShell({ children }: { children: ReactNode }) {
  const path = usePathname() ?? '/workbench';
  const workspace = useSearchParams()?.get('workspace_id') ?? null;
  return <WorkspaceShell key={workspace} workspace={workspace} path={path}>{children}</WorkspaceShell>;
}

type Navigation = { name: string; paths: string[] };

function WorkspaceShell({ children, workspace, path }: { children: ReactNode; workspace: string | null; path: string }) {
  const [navigation, setNavigation] = useState<Navigation>();
  const [error, setError] = useState('');
  useEffect(() => {
    let pending: AbortController | undefined;
    async function refresh() {
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      try {
        const response = await fetch(workbenchHref('/api/workbench/navigation', workspace), {
          cache: 'no-store', signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || '暂时无法读取工作空间。');
        if (!controller.signal.aborted) { setNavigation(data); setError(''); }
      } catch (failure) {
        if (!controller.signal.aborted) {
          setNavigation(undefined);
          setError(failure instanceof Error ? failure.message : '暂时无法读取工作空间。');
        }
      }
    }
    void refresh();
    window.addEventListener('focus', refresh);
    return () => { pending?.abort(); window.removeEventListener('focus', refresh); };
  }, [workspace, path]);
  const sections = workbenchSections.filter(entry => navigation?.paths.includes(entry.path));
  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b bg-card">
        <div className="mx-auto flex max-w-[100rem] flex-wrap items-center justify-between gap-2 px-4 py-3.5 md:px-8">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <Link href="/" className="flex items-center gap-2 font-semibold">
              <span className="rounded-lg bg-primary p-1.5 text-primary-foreground">
                <Layers3 size={20} />
              </span>
              Shop Gate
            </Link>
            <ChevronRight size={15} className="text-muted-foreground" aria-hidden />
            <Link href={workbenchHref('/workbench', workspace)} className="text-sm font-medium">
              Agent 工作台
            </Link>
            {navigation && <span className="max-w-16 truncate md:max-w-40 text-sm text-muted-foreground" title={navigation.name}>{navigation.name}</span>}
          </div>
          <div className="flex items-center gap-2">
            <ThemeToggle compact />
            <AuthUserMenu variant="header" />
          </div>
        </div>
      </header>
      <div className="mx-auto flex max-w-[100rem] flex-col lg:flex-row">
        <aside className="shrink-0 border-b bg-card/50 lg:min-h-[calc(100vh-60px)] lg:w-52 lg:border-b-0 lg:border-r">
          {navigation ? <nav
            aria-label="Agent 工作台导航"
            className="flex gap-1 overflow-x-auto px-3 py-2 lg:block lg:space-y-1 lg:px-4 lg:py-6"
          >
            {sections.map((entry, i) => {
              const Icon = icons[entry.path];
              const active = path === entry.path || (i > 0 && path.startsWith(entry.path + '/'));
              return (
                <div key={entry.path}>
                  {(i === 0 || sections[i - 1].group !== entry.group) && (
                    <p className="mb-2 mt-5 hidden px-3 text-xs font-medium text-muted-foreground first:mt-0 lg:block">
                      {entry.group}
                    </p>
                  )}
                  <Link
                    prefetch={false}
                    href={workbenchHref(entry.path, workspace)}
                    aria-current={active ? 'page' : undefined}
                    className={
                      'flex items-center gap-2.5 whitespace-nowrap rounded-lg px-3 py-2 text-sm focus-visible:outline-primary ' +
                      (active
                        ? 'bg-primary/10 font-semibold text-primary'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground')
                    }
                  >
                    <Icon size={17} aria-hidden />
                    {entry.label}
                  </Link>
                </div>
              );
            })}
          </nav> : <p role="status" className="p-4 text-sm text-muted-foreground">
            {error || '正在读取工作空间…'} {error && <Link href="/workbench" className="underline">选择空间</Link>}
          </p>}
          <Link
            href="/"
            className="mx-7 mt-5 hidden items-center gap-2 text-sm text-muted-foreground hover:text-foreground lg:flex"
          >
            <ArrowLeft size={14} />
            经营工作台
          </Link>
        </aside>
        <div className="min-w-0 flex-1 px-4 py-6 md:px-8 lg:px-10 lg:py-9"><WorkspaceRoutes.Provider value={navigation?.paths ?? []}>{children}</WorkspaceRoutes.Provider></div>
      </div>
    </div>
  );
}
