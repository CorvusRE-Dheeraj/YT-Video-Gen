import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, FileText, MoreHorizontal, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'sonner';
import { ConfirmDialog, Menu } from '../components/ui/dialog';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBlock,
  Input,
  LoadingBlock,
  PageHeader,
  Pagination,
  Select,
} from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { api, errorMessage } from '../lib/api';
import { relativeTime } from '../lib/format';
import type { Paginated, PromptTemplate } from '../lib/types';
import { usePageTitle } from '../stores/header';

export default function Prompts() {
  usePageTitle('Prompt Templates');
  const canEdit = useCan('EDITOR');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [deleting, setDeleting] = useState<PromptTemplate | null>(null);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['prompts', page, search, category],
    queryFn: () => api.get<Paginated<PromptTemplate> & { categories: string[] }>('/prompts', { page, pageSize: 24, search, category }),
    placeholderData: (p) => p,
  });
  const duplicate = useMutation({
    mutationFn: (p: PromptTemplate) => api.post<PromptTemplate>(`/prompts/${p.id}/duplicate`),
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: ['prompts'] });
      void navigate(`/prompts/${p.id}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (p: PromptTemplate) => api.delete(`/prompts/${p.id}`),
    onSuccess: () => {
      setDeleting(null);
      toast.success('Template deleted');
      void qc.invalidateQueries({ queryKey: ['prompts'] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <div className="mx-auto max-w-[1400px] p-6">
      <PageHeader
        title="Prompt Templates"
        description="Reusable video briefs with variables like {{topic}} and a rotating list of topics."
        actions={
          canEdit ? (
            <Link to="/prompts/new">
              <Button variant="primary">
                <Plus className="h-4 w-4" /> New template
              </Button>
            </Link>
          ) : null
        }
      />
      <div className="mb-4 flex flex-wrap gap-2">
        <Input
          placeholder="Search templates…"
          aria-label="Search templates"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
          className="max-w-xs"
        />
        <Select
          value={category}
          onChange={(e) => {
            setCategory(e.target.value);
            setPage(1);
          }}
          className="w-48"
          aria-label="Filter by category"
        >
          <option value="">All categories</option>
          {data?.categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </Select>
      </div>
      {isLoading ? (
        <LoadingBlock />
      ) : error ? (
        <ErrorBlock error={error} onRetry={() => void refetch()} />
      ) : !data?.items.length ? (
        <Card>
          <EmptyState
            icon={<FileText className="h-5 w-5" />}
            title="No templates"
            description="Create a template to reuse prompts across workflows."
          />
        </Card>
      ) : (
        <>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {data.items.map((p) => (
              <Card key={p.id} className="flex flex-col p-4 transition-colors hover:border-line-strong">
                <div className="flex items-start justify-between gap-2">
                  <Link to={`/prompts/${p.id}`} className="min-w-0">
                    <h3 className="truncate text-sm font-semibold hover:text-accent">{p.name}</h3>
                  </Link>
                  {canEdit ? (
                    <Menu
                      trigger={
                        <Button size="icon-sm" variant="ghost" aria-label={`Actions for ${p.name}`}>
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      }
                      items={[
                        { label: 'Duplicate', icon: <Copy className="h-4 w-4" />, onSelect: () => duplicate.mutate(p) },
                        { label: 'Delete', icon: <Trash2 className="h-4 w-4" />, danger: true, onSelect: () => setDeleting(p) },
                      ]}
                    />
                  ) : null}
                </div>
                <p className="mt-1 line-clamp-2 text-xs text-muted">{p.description || p.content}</p>
                <div className="mt-auto flex flex-wrap items-center gap-2 pt-3 text-xs text-faint">
                  <Badge>{p.category}</Badge>
                  {p.isExample ? <Badge tone="info">example</Badge> : null}
                  <span>{p._count?.topics ?? 0} topics</span>
                  <span>v{p.version}</span>
                  <span className="ml-auto">{relativeTime(p.updatedAt)}</span>
                </div>
              </Card>
            ))}
          </div>
          {data.total > data.pageSize ? (
            <Card className="mt-3">
              <Pagination page={page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
            </Card>
          ) : null}
        </>
      )}
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(v) => !v && setDeleting(null)}
        title="Delete template?"
        description={`"${deleting?.name}" and its topics will be deleted. Workflows that use it will fail validation until another template is selected.`}
        confirmLabel="Delete"
        danger
        loading={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </div>
  );
}
