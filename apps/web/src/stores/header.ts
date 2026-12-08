import { useEffect } from 'react';
import { create } from 'zustand';

export interface Crumb {
  label: string;
  to?: string;
}

interface HeaderState {
  title: string;
  crumbs: Crumb[];
  set: (title: string, crumbs: Crumb[]) => void;
}

export const useHeader = create<HeaderState>((set) => ({
  title: '',
  crumbs: [],
  set: (title, crumbs) => set({ title, crumbs }),
}));

/** Sets the top-bar title, breadcrumbs and document title for the current page. */
export function usePageTitle(title: string, crumbs: Crumb[] = []) {
  const setHeader = useHeader((s) => s.set);
  const key = JSON.stringify(crumbs);
  useEffect(() => {
    setHeader(title, crumbs);
    document.title = title ? `${title} · AI Workflow Studio` : 'AI Workflow Automation Studio';
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, key, setHeader]);
}
