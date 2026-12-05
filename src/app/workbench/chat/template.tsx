import { Suspense, type ReactNode } from 'react';
import { ChatMemoryPanel } from './memory/preferences';

export default function ChatTemplate({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <Suspense fallback={null}>
        <ChatMemoryPanel />
      </Suspense>
    </>
  );
}
