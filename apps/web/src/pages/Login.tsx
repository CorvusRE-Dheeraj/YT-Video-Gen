import { zodResolver } from '@hookform/resolvers/zod';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { z } from 'zod';
import { Button, Field, Input, LoadingBlock } from '../components/ui/primitives';
import { useMe } from '../hooks/auth';
import { api, errorMessage } from '../lib/api';
import { BACKEND_CONFIGURED } from '../lib/config';
import type { User } from '../lib/types';

const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  password: z.string().min(1, 'Enter your password'),
});

const setupSchema = loginSchema.extend({
  name: z.string().trim().min(1, 'Enter your name').max(100),
  password: z
    .string()
    .min(12, 'Use at least 12 characters')
    .regex(/[A-Za-z]/, 'Include at least one letter')
    .regex(/[0-9]/, 'Include at least one digit'),
});

type SetupValues = z.infer<typeof setupSchema>;

export function LoginPage() {
  const { data: me, isLoading } = useMe();
  const { data: boot } = useQuery({
    queryKey: ['bootstrap'],
    queryFn: () => api.get<{ needsSetup: boolean }>('/auth/bootstrap'),
    enabled: BACKEND_CONFIGURED,
  });
  const qc = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [serverError, setServerError] = useState<string | null>(null);
  const setup = boot?.needsSetup === true;
  const form = useForm<SetupValues>({
    resolver: zodResolver(setup ? setupSchema : (loginSchema as unknown as typeof setupSchema)),
    defaultValues: { email: '', password: '', name: '' },
  });

  if (isLoading) return <LoadingBlock />;
  if (me) return <Navigate to={(location.state as { from?: string } | null)?.from ?? '/'} replace />;

  const onSubmit = form.handleSubmit(async (values) => {
    setServerError(null);
    try {
      const res = setup
        ? await api.post<{ user: User }>('/auth/register', values)
        : await api.post<{ user: User }>('/auth/login', { email: values.email, password: values.password });
      qc.setQueryData(['me'], res.user);
      await navigate((location.state as { from?: string } | null)?.from ?? '/', { replace: true });
    } catch (err) {
      setServerError(errorMessage(err));
    }
  });

  const { errors, isSubmitting } = form.formState;

  return (
    <div className="flex min-h-full items-center justify-center bg-bg p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="mb-4 h-12 w-12" />
          <h1 className="text-xl font-semibold">AI Video Studio</h1>
          <p className="mt-1 text-sm text-muted">
            {setup ? 'Create the administrator account to get started.' : 'Sign in to your workspace.'}
          </p>
        </div>
        {!BACKEND_CONFIGURED ? (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm"
            data-testid="backend-missing"
          >
            <p className="font-medium">Backend not configured</p>
            <p className="mt-1 text-muted">
              This static build has no API URL. Set the repository variable <span className="font-mono">API_BASE_URL</span> to the HTTPS
              address of the hosted API and publish again. See README → GitHub Pages.
            </p>
          </div>
        ) : null}
        <form onSubmit={(e) => void onSubmit(e)} className="space-y-4 rounded-xl border border-line bg-surface p-6" noValidate>
          {setup ? (
            <Field label="Name" htmlFor="name" error={errors.name?.message}>
              <Input id="name" autoComplete="name" {...form.register('name')} />
            </Field>
          ) : null}
          <Field label="Email" htmlFor="email" error={errors.email?.message}>
            <Input id="email" type="email" autoComplete="email" {...form.register('email')} />
          </Field>
          <Field
            label="Password"
            htmlFor="password"
            error={errors.password?.message}
            help={setup ? 'At least 12 characters with letters and digits.' : undefined}
          >
            <Input
              id="password"
              type="password"
              autoComplete={setup ? 'new-password' : 'current-password'}
              {...form.register('password')}
            />
          </Field>
          {serverError ? (
            <p className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger" role="alert">
              {serverError}
            </p>
          ) : null}
          <Button type="submit" variant="primary" className="w-full justify-center" loading={isSubmitting}>
            {setup ? 'Create admin account' : 'Sign in'}
          </Button>
        </form>
        {setup ? (
          <p className="mt-4 text-center text-xs text-faint">
            The first account becomes the administrator and receives example templates and a demo workflow.
          </p>
        ) : null}
      </div>
    </div>
  );
}
