import { create } from 'zustand';

type Theme = 'dark' | 'light';

interface UiState {
  theme: Theme;
  sidebarCollapsed: boolean;
  setTheme: (t: Theme) => void;
  toggleTheme: () => void;
  toggleSidebar: () => void;
}

const readTheme = (): Theme => {
  try {
    return localStorage.getItem('studio-theme') === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
};

function applyTheme(t: Theme) {
  const el = document.documentElement;
  el.classList.remove('dark', 'light');
  el.classList.add(t);
  try {
    localStorage.setItem('studio-theme', t);
  } catch {
    /* storage unavailable */
  }
}

export const useUi = create<UiState>((set, get) => ({
  theme: readTheme(),
  sidebarCollapsed: (() => {
    try {
      return localStorage.getItem('studio-sidebar') === 'collapsed';
    } catch {
      return false;
    }
  })(),
  setTheme: (theme) => {
    applyTheme(theme);
    set({ theme });
  },
  toggleTheme: () => get().setTheme(get().theme === 'dark' ? 'light' : 'dark'),
  toggleSidebar: () => {
    const next = !get().sidebarCollapsed;
    try {
      localStorage.setItem('studio-sidebar', next ? 'collapsed' : 'expanded');
    } catch {
      /* ignore */
    }
    set({ sidebarCollapsed: next });
  },
}));
