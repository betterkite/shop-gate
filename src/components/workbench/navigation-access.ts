'use client';

import { createContext, useContext } from 'react';

export const WorkspaceRoutes = createContext<readonly string[]>([]);

export function useWorkspaceRoute(path: string) {
  return useContext(WorkspaceRoutes).includes(path);
}
