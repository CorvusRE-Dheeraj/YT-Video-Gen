import { useQuery } from '@tanstack/react-query';
import { Workflow } from 'lucide-react';
import { Link, Navigate } from 'react-router';
import { Button, EmptyState, ErrorBlock, LoadingBlock } from '../components/ui/primitives';
import { api } from '../lib/api';
import type { Paginated, WorkflowSummary } from '../lib/types';
import { usePageTitle } from '../stores/header';

/** "Workflow Builder" nav entry: opens the most recently edited workflow. */
export default function BuilderIndex() {
  usePageTitle('Workflow Builder');
  const { data, isLoading, error } = useQuery({
    queryKey: ['workflows', 'latest'],
    queryFn: () => api.get<Paginated<WorkflowSummary>>('/workflows', { pageSize: 1, sort: 'updatedAt', order: 'desc' }),
  });
  if (isLoading) return <LoadingBlock />;
  if (error) return <ErrorBlock error={error} />;
  const wf = data?.items[0];
  if (wf) return <Navigate to={`/workflows/${wf.id}`} replace />;
  return (
    <EmptyState
      icon={<Workflow className="h-5 w-5" />}
      title="No workflow to open"
      description="Create a workflow first; the builder opens your most recently edited one."
      action={
        <Link to="/workflows?new=1">
          <Button variant="primary">New workflow</Button>
        </Link>
      }
    />
  );
}
