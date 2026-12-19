import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  BarChart3,
  Bell,
  BookOpen,
  ChevronRight,
  CalendarClock,
  Clapperboard,
  Film,
  Images,
  Plus,
  FileText,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Search,
  Settings,
  Sun,
  User as UserIcon,
  Workflow,
  type LucideIcon,
  History,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router';
import { toast } from 'sonner';
import type { GlobalEvent } from '@studio/shared';
import { useCan, useLogout, useMe } from '../../hooks/auth';
import { useSettings } from '../../hooks/queries';
import { useEventStream } from '../../hooks/sse';
import { api } from '../../lib/api';
import { cn, relativeTime } from '../../lib/format';
import type { HealthResponse, Notification } from '../../lib/types';
import { useHeader } from '../../stores/header';
import { appUrl } from '../../lib/config';
import { useUi } from '../../stores/ui';
import { Menu } from '../ui/dialog';
import { Badge, Button, Tooltip } from '../ui/primitives';

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
}

/** Studio pages cover everyday use; Advanced exposes the workflow engine; Workspace holds setup. */
const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Studio',
    items: [
      { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
      { to: '/create', label: 'Create Video', icon: Clapperboard },
      { to: '/videos', label: 'My Videos', icon: Film },
      { to: '/automation', label: 'Automation', icon: CalendarClock },
      { to: '/executions', label: 'Executions', icon: History },
    ],
  },
  {
    label: 'Advanced',
    items: [
      { to: '/workflows', label: 'Workflows', icon: Workflow },
      { to: '/builder', label: 'Workflow Builder', icon: Activity },
      { to: '/prompts', label: 'Prompt Templates', icon: FileText },
      { to: '/media-library', label: 'Media Library', icon: Images },
    ],
  },
  {
    label: 'Workspace',
    items: [
      { to: '/integrations', label: 'Integrations', icon: Plug },
      { to: '/credentials', label: 'Credentials', icon: KeyRound },
      { to: '/analytics', label: 'Analytics', icon: BarChart3 },
      { to: '/settings', label: 'Settings', icon: Settings },
      { to: '/help', label: 'Help', icon: BookOpen },
    ],
  },
];

/** True while the viewport matches the query (e.g. narrow screens). */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => (typeof window !== 'undefined' ? window.matchMedia(query).matches : false));
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatches(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return matches;
}

function Sidebar() {
  const narrow = useMediaQuery('(max-width: 1023px)');
  const userCollapsed = useUi((s) => s.sidebarCollapsed);
  // On narrow screens the sidebar always shows icons only, leaving room for content.
  const collapsed = userCollapsed || narrow;
  const toggle = useUi((s) => s.toggleSidebar);
  return (
    <aside
      className={cn('flex shrink-0 flex-col border-r border-line bg-sidebar transition-[width]', collapsed ? 'w-[60px]' : 'w-[232px]')}
      aria-label="Main navigation"
    >
      <div className="flex h-14 items-center gap-2.5 border-b border-line px-3.5">
        <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="h-7 w-7 shrink-0" />
        {!collapsed ? (
          <div className="min-w-0 leading-tight">
            <div className="truncate text-sm font-semibold">AI Video Studio</div>
            <div className="truncate text-[11px] text-faint">Create · automate · publish</div>
          </div>
        ) : null}
      </div>
      <nav aria-label="Main" className="flex-1 overflow-y-auto p-2">
        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="mb-3 space-y-0.5" role="group" aria-label={group.label}>
            {collapsed ? (
              <div className="mx-2 mb-1.5 mt-1 border-t border-line first:hidden" aria-hidden />
            ) : (
              <p className="px-2.5 pb-1 pt-1.5 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-faint">{group.label}</p>
            )}
            {group.items.map((item) => {
              const link = (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.end ?? false}
                  className={({ isActive }) =>
                    cn(
                      'flex h-9 items-center gap-3 rounded-lg px-2.5 text-[13.5px] transition-colors',
                      isActive ? 'bg-surface-2 font-medium text-fg' : 'text-muted hover:bg-surface-2/70 hover:text-fg',
                      collapsed && 'justify-center px-0',
                    )
                  }
                >
                  {({ isActive }) => (
                    <>
                      <item.icon className={cn('h-[18px] w-[18px] shrink-0', isActive && 'text-accent')} aria-hidden />
                      {!collapsed ? <span className="truncate">{item.label}</span> : <span className="sr-only">{item.label}</span>}
                    </>
                  )}
                </NavLink>
              );
              return collapsed ? (
                <Tooltip key={item.to} content={item.label} side="right">
                  {link}
                </Tooltip>
              ) : (
                link
              );
            })}
          </div>
        ))}
      </nav>
      <div className={cn('border-t border-line p-2', narrow && 'hidden')}>
        <Button
          variant="ghost"
          size="sm"
          className={cn('w-full', collapsed ? 'justify-center' : 'justify-start')}
          onClick={toggle}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          {collapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
          {!collapsed ? 'Collapse' : null}
        </Button>
      </div>
    </aside>
  );
}

interface SearchResults {
  workflows: { id: string; name: string; status: string }[];
  prompts: { id: string; name: string; category: string }[];
  videos: { id: string; title: string; status: string }[];
  executions: { id: string; status: string }[];
}

function GlobalSearch() {
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    const onDoc = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        inputRef.current?.focus();
        setOpen(true);
      }
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, []);
  const { data, isFetching } = useQuery({
    queryKey: ['search', debounced],
    queryFn: () => api.get<SearchResults>('/search', { q: debounced }),
    enabled: debounced.length > 0,
  });
  const go = (to: string) => {
    setOpen(false);
    setQ('');
    void navigate(to);
  };
  const groups = data
    ? [
        { label: 'Workflows', items: data.workflows.map((w) => ({ key: w.id, label: w.name, to: `/workflows/${w.id}` })) },
        { label: 'Prompt templates', items: data.prompts.map((p) => ({ key: p.id, label: p.name, to: `/prompts/${p.id}` })) },
        { label: 'Videos', items: data.videos.map((v) => ({ key: v.id, label: v.title, to: `/videos/${v.id}` })) },
        { label: 'Executions', items: data.executions.map((e) => ({ key: e.id, label: e.id, to: `/executions/${e.id}` })) },
      ].filter((g) => g.items.length)
    : [];
  return (
    <div ref={ref} className="relative hidden w-full max-w-sm sm:block">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" aria-hidden />
      <input
        ref={inputRef}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        placeholder="Search workflows, prompts, videos…"
        aria-label="Global search"
        className="h-8 w-full rounded-lg border border-line bg-surface-2 pl-8 pr-14 text-sm placeholder:text-faint focus:border-accent focus:outline-none"
      />
      <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-line px-1 text-[10px] text-faint">
        Ctrl K
      </span>
      {open && debounced ? (
        <div className="absolute left-0 right-0 top-10 z-50 max-h-96 overflow-y-auto rounded-lg border border-line bg-surface-2 p-1 shadow-xl">
          {isFetching && !data ? <p className="px-3 py-2 text-sm text-muted">Searching…</p> : null}
          {data && groups.length === 0 ? <p className="px-3 py-2 text-sm text-muted">No results for “{debounced}”</p> : null}
          {groups.map((g) => (
            <div key={g.label} className="py-1">
              <p className="px-2 py-1 text-[11px] uppercase tracking-wide text-faint">{g.label}</p>
              {g.items.map((it) => (
                <button
                  key={it.key}
                  type="button"
                  onClick={() => go(it.to)}
                  className="block w-full truncate rounded-md px-2 py-1.5 text-left text-sm hover:bg-surface-3"
                >
                  {it.label}
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Notifications() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { data } = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api.get<{ items: Notification[]; unread: number }>('/notifications'),
    refetchInterval: 60_000,
  });
  useEffect(() => {
    const onDoc = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);
  const markAll = async () => {
    await api.post('/notifications/read-all');
    await qc.invalidateQueries({ queryKey: ['notifications'] });
  };
  const levelColor = { error: 'bg-danger', warn: 'bg-warning', info: 'bg-info', debug: 'bg-faint' } as const;
  return (
    <div ref={ref} className="relative">
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Notifications${data?.unread ? ` (${data.unread} unread)` : ''}`}
        onClick={() => setOpen((v) => !v)}
      >
        <Bell className="h-[18px] w-[18px]" />
        {data?.unread ? <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent" aria-hidden /> : null}
      </Button>
      {open ? (
        <div className="absolute right-0 top-11 z-50 w-96 rounded-xl border border-line bg-surface-2 shadow-xl">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <span className="text-sm font-semibold">Notifications</span>
            {data?.unread ? (
              <Button size="sm" variant="ghost" onClick={() => void markAll()}>
                Mark all read
              </Button>
            ) : null}
          </div>
          <div className="max-h-96 overflow-y-auto">
            {!data?.items.length ? <p className="px-3 py-6 text-center text-sm text-muted">No notifications yet</p> : null}
            {data?.items.map((n) => (
              <Link
                key={n.id}
                to={n.link ?? '#'}
                onClick={() => setOpen(false)}
                className={cn(
                  'flex gap-2.5 border-b border-line px-3 py-2.5 last:border-0 hover:bg-surface-3',
                  !n.readAt && 'bg-surface-3/40',
                )}
              >
                <span className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', levelColor[n.level])} aria-hidden />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{n.title}</span>
                  <span className="block text-xs text-muted">{n.message}</span>
                  <span className="mt-0.5 block text-[11px] text-faint">{relativeTime(n.createdAt)}</span>
                </span>
              </Link>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function SystemStatus() {
  const { data, isError } = useQuery({
    queryKey: ['health'],
    queryFn: () => api.get<HealthResponse>('/system/health'),
    refetchInterval: 30_000,
  });
  const ok = data?.status === 'ok' && !isError;
  const label = isError ? 'API unreachable' : data ? (ok ? 'All systems operational' : 'Degraded') : 'Checking…';
  const detail = data
    ? Object.entries(data.checks)
        .map(([k, v]) => `${k}: ${v.ok ? 'ok' : 'problem'}${v.detail ? ` (${v.detail})` : ''}`)
        .join('\n')
    : '';
  return (
    <Tooltip content={<span className="whitespace-pre-line">{`${label}\n${detail}`}</span>} side="bottom">
      <Link
        to="/settings?tab=system"
        className="hidden items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-muted hover:bg-surface-2 lg:flex"
      >
        <span className={cn('h-2 w-2 rounded-full', !data && !isError ? 'bg-faint' : ok ? 'bg-success' : 'bg-warning')} aria-hidden />
        {ok ? 'Operational' : isError ? 'Offline' : data ? 'Degraded' : '…'}
      </Link>
    </Tooltip>
  );
}

function CreateVideoButton() {
  const navigate = useNavigate();
  const canEdit = useCan('EDITOR');
  if (!canEdit) return null;
  return (
    <Button size="sm" className="mr-1 hidden sm:inline-flex" onClick={() => void navigate('/create')} data-testid="topbar-create-video">
      <Plus className="h-4 w-4" /> Create Video
    </Button>
  );
}

function Topbar({ demoMode }: { demoMode: boolean | undefined }) {
  const { title, crumbs } = useHeader();
  const theme = useUi((s) => s.theme);
  const toggleTheme = useUi((s) => s.toggleTheme);
  const { data: me } = useMe();
  const logout = useLogout();
  const navigate = useNavigate();
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-bg px-3 sm:gap-4 sm:px-5">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1 text-sm">
          {crumbs.map((c, i) => (
            <span key={i} className="flex min-w-0 items-center gap-1 text-muted">
              {c.to ? (
                <Link to={c.to} className="truncate hover:text-fg">
                  {c.label}
                </Link>
              ) : (
                <span className="truncate">{c.label}</span>
              )}
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
            </span>
          ))}
          <span className="truncate font-medium text-fg">{title}</span>
        </nav>
        {demoMode ? (
          <Tooltip
            content="Demo mode: no external API is called, uploads are simulated and nothing is published. Switch in Settings."
            side="bottom"
          >
            <Link to="/settings">
              <Badge tone="waiting" className="text-[11px] tracking-wide">
                DEMO MODE
              </Badge>
            </Link>
          </Tooltip>
        ) : demoMode === false ? (
          <Tooltip content="Real mode: workflows call real providers and may consume paid API credits." side="bottom">
            <Link to="/settings">
              <Badge tone="danger">REAL MODE</Badge>
            </Link>
          </Tooltip>
        ) : null}
      </div>
      <GlobalSearch />
      <div className="flex items-center gap-1">
        <CreateVideoButton />
        <SystemStatus />
        <Notifications />
        <Button
          variant="ghost"
          size="icon"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
        >
          {theme === 'dark' ? <Sun className="h-[18px] w-[18px]" /> : <Moon className="h-[18px] w-[18px]" />}
        </Button>
        <Menu
          trigger={
            <button
              type="button"
              className="ml-1 flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-surface-2"
              aria-label="Account menu"
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-accent/20 text-xs font-semibold text-accent">
                {me?.name.slice(0, 1).toUpperCase()}
              </span>
              <span className="hidden text-left leading-tight xl:block">
                <span className="block text-xs font-medium">{me?.name}</span>
                <span className="block text-[10px] text-faint">{me?.role}</span>
              </span>
            </button>
          }
          items={[
            { label: me?.email ?? '', icon: <UserIcon className="h-4 w-4" />, onSelect: () => void navigate('/settings'), disabled: false },
            'separator',
            {
              label: 'Log out',
              icon: <LogOut className="h-4 w-4" />,
              danger: true,
              onSelect: () =>
                logout.mutate(undefined, {
                  onSuccess: () => void navigate('/login'),
                }),
            },
          ]}
        />
      </div>
    </header>
  );
}

export function AppShell() {
  const qc = useQueryClient();
  const { data: settings } = useSettings();

  // Live updates: refresh lists and surface important events as toasts.
  useEventStream<GlobalEvent>('/events', (ev) => {
    if (ev.type === 'execution.status') {
      void qc.invalidateQueries({ queryKey: ['executions'] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      void qc.invalidateQueries({ queryKey: ['workflows'] });
      if (ev.status === 'FAILED')
        toast.error('Execution failed', {
          description: ev.errorMessage ?? undefined,
          action: { label: 'Open', onClick: () => window.location.assign(appUrl(`/executions/${ev.executionId}`)) },
        });
      if (ev.status === 'WAITING_FOR_APPROVAL')
        toast.info('A video is waiting for your approval', {
          action: { label: 'Review', onClick: () => window.location.assign(appUrl(`/executions/${ev.executionId}`)) },
        });
      if (ev.status === 'SUCCESS' || ev.status === 'FAILED') void qc.invalidateQueries({ queryKey: ['videos'] });
    }
    if (ev.type === 'notification') void qc.invalidateQueries({ queryKey: ['notifications'] });
  });

  return (
    <div className="flex h-full">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-accent focus:px-3 focus:py-1 focus:text-accent-fg"
      >
        Skip to content
      </a>
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <Topbar demoMode={settings?.mode.demoMode} />
        <main id="main" className="min-h-0 flex-1 overflow-y-auto">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
