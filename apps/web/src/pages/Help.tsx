import { CATEGORY_LABELS, NODE_DEFINITIONS } from '@studio/node-registry';
import { BookOpen, ExternalLink } from 'lucide-react';
import { NodeIcon } from '../components/node-icon';
import { Card, CardHeader, Kbd, PageHeader } from '../components/ui/primitives';
import { usePageTitle } from '../stores/header';
import { apiUrl } from '../lib/config';

const SHORTCUTS: [string, string][] = [
  ['Ctrl S', 'Save workflow'],
  ['Ctrl Z', 'Undo'],
  ['Ctrl Y / Ctrl Shift Z', 'Redo'],
  ['Ctrl C / Ctrl V', 'Copy / paste selected nodes'],
  ['Ctrl D', 'Duplicate selected nodes'],
  ['Delete / Backspace', 'Delete selection'],
  ['Shift + drag', 'Box-select nodes'],
  ['Ctrl K', 'Global search'],
];

const FAQ: [string, string][] = [
  [
    'What does demo mode do?',
    'Every external call (Gemini, video generation, text-to-speech, stock media, YouTube) is replaced by an offline simulation. FFmpeg rendering is real. Simulated uploads get ids starting with "demo_", have no URL and are labelled "Simulated" everywhere.',
  ],
  [
    'How do I go live?',
    '1) Add a Gemini API key under Credentials. 2) Optionally add Google Cloud TTS and Pexels or Pixabay keys. 3) Configure the Google OAuth client in .env and connect a YouTube channel under Integrations. 4) Enter verified pricing and budgets in Settings. 5) Select the credentials on the nodes, validate and switch Settings → Mode to real.',
  ],
  [
    'Why is my upload private?',
    "Private is the default. Videos uploaded through API projects that have not passed Google's API compliance audit are locked to private by YouTube, regardless of the requested privacy.",
  ],
  [
    'What happens if the server restarts mid-run?',
    'Executions are stored in PostgreSQL. On worker start, interrupted nodes are re-queued; completed nodes are not repeated. Uploads resume from the stored resumable session, and an upload whose result is uncertain is reconciled with YouTube instead of being re-uploaded.',
  ],
  [
    'How does retry work?',
    'Retry creates a new execution that reuses the outputs of every successful node (checkpoints) and runs the failed node and everything after it.',
  ],
  [
    'What happens when a scheduled run overlaps a running one?',
    'By default the new run is skipped and recorded as SKIPPED with the reason. You can change this in the workflow settings to queue it instead.',
  ],
  [
    'Are expressions executed as code?',
    'No. {{path.to.value}} placeholders are plain lookups into upstream node output. Arbitrary JavaScript is never executed.',
  ],
];

export default function Help() {
  usePageTitle('Help');
  return (
    <div className="mx-auto max-w-[1100px] space-y-4 p-6">
      <PageHeader title="Help" description="How the studio works, node reference and keyboard shortcuts." />
      <Card>
        <CardHeader title="Getting started" />
        <ol className="list-decimal space-y-2 py-4 pl-10 pr-4 text-sm text-muted">
          <li>
            Open <span className="text-fg">Workflows</span> and create a workflow from the “AI video → YouTube” template (or open the demo
            workflow).
          </li>
          <li>Click nodes to configure them in the right panel; drag new nodes from the left library and connect handles.</li>
          <li>
            Click <span className="text-fg">Execute workflow</span> to run it now. Node borders turn blue (running), green (success), red
            (failed) or purple (waiting).
          </li>
          <li>Inspect results in the bottom panel, on the Executions page and under Generated Videos.</li>
          <li>
            Toggle <span className="text-fg">Active</span> to run the workflow on its schedule (default every 6 hours).
          </li>
        </ol>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Keyboard shortcuts" />
          <ul className="divide-y divide-line">
            {SHORTCUTS.map(([k, d]) => (
              <li key={k} className="flex items-center justify-between px-4 py-2 text-sm">
                <span className="text-muted">{d}</span>
                <Kbd>{k}</Kbd>
              </li>
            ))}
          </ul>
        </Card>
        <Card>
          <CardHeader title="Resources" />
          <ul className="space-y-2 p-4 text-sm">
            <li>
              <a
                href={apiUrl('/api/docs')}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-accent hover:underline"
              >
                <BookOpen className="h-4 w-4" /> REST API reference (OpenAPI) <ExternalLink className="h-3 w-3" />
              </a>
            </li>
            <li className="text-muted">
              Project documentation lives in the repository: README.md and docs/ (architecture, workflow engine, providers, deployment,
              troubleshooting).
            </li>
          </ul>
        </Card>
      </div>
      <Card>
        <CardHeader title="Frequently asked questions" />
        <div className="divide-y divide-line">
          {FAQ.map(([q, a]) => (
            <details key={q} className="group px-4 py-3">
              <summary className="cursor-pointer text-sm font-medium">{q}</summary>
              <p className="mt-2 text-sm text-muted">{a}</p>
            </details>
          ))}
        </div>
      </Card>
      <Card>
        <CardHeader title="Node reference" />
        <ul className="divide-y divide-line">
          {NODE_DEFINITIONS.map((d) => (
            <li key={d.type} className="flex gap-3 px-4 py-3">
              <NodeIcon name={d.icon} className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
              <div className="min-w-0">
                <p className="text-sm font-medium">
                  {d.displayName}{' '}
                  <span className="ml-1 text-xs font-normal text-faint">
                    {CATEGORY_LABELS[d.category]} · {d.type}
                  </span>
                </p>
                <p className="text-sm text-muted">{d.description}</p>
                {d.credential ? (
                  <p className="mt-0.5 text-xs text-faint">
                    Credential: {d.credential.label}
                    {d.credential.requiredInRealMode ? ' (required in real mode)' : ''}
                  </p>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
