import { lazy, Suspense, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { AppShell } from './components/layout/AppShell';
import { LoadingBlock } from './components/ui/primitives';
import { useMe } from './hooks/auth';
import { ROUTER_BASENAME } from './lib/config';
import { LoginPage } from './pages/Login';

const Overview = lazy(() => import('./pages/Overview'));
const Workflows = lazy(() => import('./pages/Workflows'));
const Builder = lazy(() => import('./pages/Builder'));
const BuilderIndex = lazy(() => import('./pages/BuilderIndex'));
const Prompts = lazy(() => import('./pages/Prompts'));
const PromptEditor = lazy(() => import('./pages/PromptEditor'));
const Integrations = lazy(() => import('./pages/Integrations'));
const Credentials = lazy(() => import('./pages/Credentials'));
const Executions = lazy(() => import('./pages/Executions'));
const ExecutionDetail = lazy(() => import('./pages/ExecutionDetail'));
const Videos = lazy(() => import('./pages/Videos'));
const VideoDetail = lazy(() => import('./pages/VideoDetail'));
const Published = lazy(() => import('./pages/Published'));
const Analytics = lazy(() => import('./pages/Analytics'));
const Settings = lazy(() => import('./pages/Settings'));
const Help = lazy(() => import('./pages/Help'));
const NotFound = lazy(() => import('./pages/NotFound'));
const CreateVideo = lazy(() => import('./pages/CreateVideo'));
const Automation = lazy(() => import('./pages/Automation'));
const MediaLibrary = lazy(() => import('./pages/MediaLibrary'));

function RequireAuth({ children }: { children: ReactNode }) {
  const { data: me, isLoading } = useMe();
  const location = useLocation();
  if (isLoading) return <LoadingBlock />;
  if (!me) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  return <>{children}</>;
}

export function App() {
  return (
    <BrowserRouter basename={ROUTER_BASENAME || undefined}>
      <Suspense fallback={<LoadingBlock />}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route
            element={
              <RequireAuth>
                <AppShell />
              </RequireAuth>
            }
          >
            <Route index element={<Overview />} />
            <Route path="create" element={<CreateVideo />} />
            <Route path="automation" element={<Automation />} />
            <Route path="media-library" element={<MediaLibrary />} />
            <Route path="workflows" element={<Workflows />} />
            <Route path="workflows/:id" element={<Builder />} />
            <Route path="builder" element={<BuilderIndex />} />
            <Route path="prompts" element={<Prompts />} />
            <Route path="prompts/:id" element={<PromptEditor />} />
            <Route path="integrations" element={<Integrations />} />
            <Route path="credentials" element={<Credentials />} />
            <Route path="executions" element={<Executions />} />
            <Route path="executions/:id" element={<ExecutionDetail />} />
            <Route path="videos" element={<Videos />} />
            <Route path="videos/:id" element={<VideoDetail />} />
            <Route path="published" element={<Published />} />
            <Route path="analytics" element={<Analytics />} />
            <Route path="settings" element={<Settings />} />
            <Route path="help" element={<Help />} />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}
