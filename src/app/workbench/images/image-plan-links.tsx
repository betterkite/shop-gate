import Link from 'next/link';
import { imagePlanLinks } from '@/lib/workbench/images/links';

export function ImagePlanLinks({ text, workspaceId }: { text: string; workspaceId: string }) {
  const links = imagePlanLinks(text, workspaceId);
  if (!links.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {links.map((href, i) => (
        <Link key={href} href={href} className="rounded border px-3 py-1.5 text-sm text-primary">
          {links.length === 1 ? '查看商品图方案与费用' : '查看商品图方案 ' + (i + 1)}
        </Link>
      ))}
    </div>
  );
}
