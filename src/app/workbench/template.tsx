import type { ReactNode } from 'react';
import { WorkbenchMobile } from '@/components/workbench/mobile/installation';

export default function WorkbenchTemplate({ children }: { children: ReactNode }) {
  return (
    <>
      <WorkbenchMobile />
      {children}
    </>
  );
}
