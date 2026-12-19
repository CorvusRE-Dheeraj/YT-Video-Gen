import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Film, ImageIcon, Pencil, Search, Trash2, Upload } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, errorMessage } from '../lib/api';
import { formatBytes } from '../lib/format';
import type { LibraryAsset, LibraryResponse, LibrarySummary } from '../lib/types';
import { ConfirmDialog, Dialog } from './ui/dialog';
import { Badge, Button, Card, CardHeader, Field, Input, LoadingBlock, Select, Textarea } from './ui/primitives';
import { apiUrl } from '../lib/config';

/**
 * Local Stock Media Library (Settings → Media library): the user's own licensed
 * MP4 videos and photos, matched to Gemini's scene descriptions by the Video
 * Generation node when its provider is "Local Stock Media Library".
 */

export const LIBRARY_KEY = ['media-library'] as const;

export function useMediaLibrary() {
  return useQuery({ queryKey: LIBRARY_KEY, queryFn: () => api.get<LibraryResponse>('/media-library') });
}

export const libraryFileUrl = (id: string) => apiUrl(`/api/media-library/${encodeURIComponent(id)}/file`);

function orientation(a: Pick<LibraryAsset, 'width' | 'height'>): 'landscape' | 'portrait' | 'square' {
  const w = a.width ?? 0;
  const h = a.height ?? 0;
  if (!w || !h) return 'landscape';
  const r = w / h;
  return r > 1.1 ? 'landscape' : r < 0.9 ? 'portrait' : 'square';
}

function seconds(n: number | null): string {
  if (!n) return '';
  return n >= 60 ? `${Math.floor(n / 60)}:${String(Math.round(n % 60)).padStart(2, '0')} min` : `${n.toFixed(1)} s`;
}

/** Readiness warnings shown above the library and inside the Video Generation node. */
export function libraryWarnings(s: LibrarySummary | undefined): string[] {
  if (!s) return [];
  const w: string[] = [];
  const total = s.videos + s.images;
  if (total === 0) return ['The library is empty. Workflows using the Local Stock Media Library will not start until you upload media.'];
  if (total < 3) w.push(`Only ${total} item(s): scenes will repeat the same footage. Upload more for variety.`);
  if (s.videos === 0) w.push('No videos yet: scenes will use photos with a slow zoom.');
  if (s.portrait === 0) w.push('No portrait media: 9:16 Shorts will be centre-cropped from landscape footage.');
  if (s.landscape === 0) w.push('No landscape media: 16:9 videos will be centre-cropped from portrait footage.');
  return w;
}

export function LibrarySummaryLine({ summary }: { summary: LibrarySummary }) {
  const cats = Object.keys(summary.categories);
  return (
    <p className="text-xs text-muted" data-testid="library-summary">
      <span className="font-medium text-fg">{summary.videos}</span> video{summary.videos === 1 ? '' : 's'} ·{' '}
      <span className="font-medium text-fg">{summary.images}</span> photo{summary.images === 1 ? '' : 's'} · {summary.landscape} landscape ·{' '}
      {summary.portrait} portrait · {summary.square} square
      {cats.length ? ` · categories: ${cats.join(', ')}` : ''}
    </p>
  );
}

interface MetaState {
  title: string;
  description: string;
  category: string;
  tags: string;
  license: string;
  attribution: string;
  sourceUrl: string;
}

const EMPTY_META: MetaState = { title: '', description: '', category: '', tags: '', license: '', attribution: '', sourceUrl: '' };

function MetaFields({
  value,
  onChange,
  idPrefix,
  categories,
  showTitle,
}: {
  value: MetaState;
  onChange: (v: MetaState) => void;
  idPrefix: string;
  categories: string[];
  showTitle: boolean;
}) {
  const set = (k: keyof MetaState) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  return (
    <>
      {showTitle ? (
        <Field label="Title" htmlFor={`${idPrefix}-title`} help="Defaults to the file name.">
          <Input id={`${idPrefix}-title`} value={value.title} maxLength={120} onChange={set('title')} />
        </Field>
      ) : null}
      <Field label="Category" htmlFor={`${idPrefix}-cat`} help="One word or short phrase, e.g. technology, nature, city.">
        <Input id={`${idPrefix}-cat`} value={value.category} maxLength={60} list={`${idPrefix}-cats`} onChange={set('category')} />
        <datalist id={`${idPrefix}-cats`}>
          {categories.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </Field>
      <Field
        label="Tags"
        htmlFor={`${idPrefix}-tags`}
        help="Comma-separated words that describe what is visible. Scenes are matched mainly on tags."
        className="md:col-span-2"
      >
        <Input
          id={`${idPrefix}-tags`}
          value={value.tags}
          maxLength={2000}
          onChange={set('tags')}
          placeholder="laptop, office, typing, teamwork, close-up"
        />
      </Field>
      <Field label="Description" htmlFor={`${idPrefix}-desc`} className="md:col-span-2">
        <Textarea id={`${idPrefix}-desc`} value={value.description} maxLength={1000} rows={2} onChange={set('description')} />
      </Field>
      <Field label="Licence / rights (required)" htmlFor={`${idPrefix}-lic`}>
        <Input
          id={`${idPrefix}-lic`}
          value={value.license}
          maxLength={300}
          onChange={set('license')}
          placeholder="Own footage / Purchased (licence #…) / CC0"
        />
      </Field>
      <Field label="Attribution (optional)" htmlFor={`${idPrefix}-attr`}>
        <Input id={`${idPrefix}-attr`} value={value.attribution} maxLength={300} onChange={set('attribution')} />
      </Field>
      <Field label="Source URL (optional)" htmlFor={`${idPrefix}-src`} className="md:col-span-2">
        <Input
          id={`${idPrefix}-src`}
          type="url"
          value={value.sourceUrl}
          maxLength={500}
          onChange={set('sourceUrl')}
          placeholder="https://… (where the licence can be checked)"
        />
      </Field>
    </>
  );
}

function UploadCard({ categories }: { categories: string[] }) {
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [meta, setMeta] = useState<MetaState>(EMPTY_META);
  const [progress, setProgress] = useState<string | null>(null);
  const upload = useMutation({
    mutationFn: async () => {
      const failures: string[] = [];
      let ok = 0;
      for (const [i, f] of files.entries()) {
        setProgress(`Uploading ${i + 1} of ${files.length}: ${f.name}`);
        const fd = new FormData();
        fd.append('file', f);
        for (const [k, v] of Object.entries(meta)) {
          if (k === 'title' && files.length > 1) continue; // per-file titles default to the file names
          if (v.trim()) fd.append(k, v.trim());
        }
        try {
          await api.upload('/media-library', fd);
          ok++;
        } catch (e) {
          failures.push(`${f.name}: ${errorMessage(e)}`);
        }
      }
      return { ok, failures };
    },
    onSuccess: ({ ok, failures }) => {
      setProgress(null);
      if (ok) toast.success(`${ok} file(s) added to the media library`);
      for (const f of failures.slice(0, 4)) toast.error(f);
      if (!failures.length) {
        setFiles([]);
        setMeta((m) => ({ ...EMPTY_META, license: m.license, category: m.category }));
        if (fileRef.current) fileRef.current.value = '';
      }
      void qc.invalidateQueries({ queryKey: LIBRARY_KEY });
    },
    onError: (e) => {
      setProgress(null);
      toast.error(errorMessage(e));
    },
  });
  return (
    <Card>
      <CardHeader
        title="Add stock footage"
        description="Upload MP4 videos or PNG/JPEG/WebP photos you are licensed to use. Files are checked by content and with FFprobe. Tags and descriptions decide which scenes they are used for."
      />
      <div className="grid gap-3 p-4 md:grid-cols-2">
        <Field
          label="Files"
          htmlFor="lib-file"
          help="MP4 up to 1 GB, photos up to 40 MB, at least 240 px on the short side. Select several to upload them with the same details."
        >
          <input
            id="lib-file"
            ref={fileRef}
            type="file"
            multiple
            accept="video/mp4,image/png,image/jpeg,image/webp"
            onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
            className="block w-full text-sm text-muted file:mr-3 file:rounded-md file:border-0 file:bg-surface-3 file:px-3 file:py-1.5 file:text-fg"
          />
        </Field>
        <div />
        <MetaFields value={meta} onChange={setMeta} idPrefix="lib" categories={categories} showTitle={files.length <= 1} />
        <div className="flex flex-wrap items-center gap-3 md:col-span-2">
          <Button
            variant="primary"
            disabled={!files.length || meta.license.trim().length < 2}
            loading={upload.isPending}
            onClick={() => upload.mutate()}
          >
            <Upload className="h-4 w-4" /> Upload{files.length > 1 ? ` ${files.length} files` : ''}
          </Button>
          {progress ? (
            <span className="text-xs text-muted" role="status">
              {progress}
            </span>
          ) : null}
          <span className="text-xs text-faint">Only upload media you have the rights to publish on YouTube.</span>
        </div>
      </div>
    </Card>
  );
}

function EditDialog({ item, onClose, categories }: { item: LibraryAsset | null; onClose: () => void; categories: string[] }) {
  const qc = useQueryClient();
  const [meta, setMeta] = useState<MetaState>(EMPTY_META);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  if (item && loadedFor !== item.id) {
    setLoadedFor(item.id);
    setMeta({
      title: item.title ?? '',
      description: item.description ?? '',
      category: item.category ?? '',
      tags: item.tags.join(', '),
      license: item.license ?? '',
      attribution: item.attribution ?? '',
      sourceUrl: item.sourceUrl ?? '',
    });
  }
  const save = useMutation({
    mutationFn: () => api.patch(`/media-library/${item!.id}`, meta),
    onSuccess: () => {
      toast.success('Saved');
      void qc.invalidateQueries({ queryKey: LIBRARY_KEY });
      onClose();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Dialog
      open={Boolean(item)}
      onOpenChange={(v) => !v && onClose()}
      title="Edit media details"
      description={item?.originalName ?? undefined}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={meta.license.trim().length < 2} onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <div className="grid gap-3 md:grid-cols-2">
        <MetaFields value={meta} onChange={setMeta} idPrefix="lib-edit" categories={categories} showTitle />
      </div>
    </Dialog>
  );
}

function Preview({ item }: { item: LibraryAsset }) {
  const portrait = orientation(item) === 'portrait';
  const cls = `w-full rounded-lg bg-black object-cover ${portrait ? 'aspect-[9/16] max-h-56' : 'aspect-video'}`;
  return item.kind === 'IMAGE' ? (
    <img src={libraryFileUrl(item.id)} alt={item.title ?? ''} loading="lazy" className={cls} />
  ) : (
    <video
      src={`${libraryFileUrl(item.id)}#t=0.5`}
      preload="metadata"
      muted
      playsInline
      controls
      className={cls}
      aria-label={item.title ?? 'Video'}
    />
  );
}

/** The library list with search, category filter, preview, edit and delete. */
export function StockLibrarySection({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const lib = useMediaLibrary();
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const [kind, setKind] = useState<'' | 'video' | 'image'>('');
  const [editing, setEditing] = useState<LibraryAsset | null>(null);
  const [deleting, setDeleting] = useState<LibraryAsset | null>(null);
  const categories = useMemo(() => Object.keys(lib.data?.summary.categories ?? {}).sort(), [lib.data]);
  const items = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (lib.data?.items ?? []).filter(
      (a) =>
        (!cat || a.category === cat) &&
        (!kind || (kind === 'image') === (a.kind === 'IMAGE')) &&
        (!needle || [a.title, a.description, a.category, a.originalName, ...a.tags].some((v) => (v ?? '').toLowerCase().includes(needle))),
    );
  }, [lib.data, q, cat, kind]);
  const remove = useMutation({
    mutationFn: (a: LibraryAsset) => api.delete(`/media-library/${a.id}`),
    onSuccess: () => {
      setDeleting(null);
      toast.success('Removed from the library');
      void qc.invalidateQueries({ queryKey: LIBRARY_KEY });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const warnings = libraryWarnings(lib.data?.summary);

  return (
    <div className="space-y-4" data-testid="stock-library">
      {canEdit ? <UploadCard categories={categories} /> : null}
      <Card>
        <CardHeader
          title="Local Stock Media Library"
          description="Used by Video Generation → “Local Stock Media Library”. No Pexels or Pixabay requests; works in scheduled runs."
        />
        <div className="space-y-3 p-4">
          {lib.data ? <LibrarySummaryLine summary={lib.data.summary} /> : null}
          {warnings.length ? (
            <ul className="space-y-1 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-muted" role="status">
              {warnings.map((w) => (
                <li key={w} className="flex gap-2">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden /> {w}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-faint" aria-hidden />
              <Input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search title, tags, description…"
                className="pl-8"
                aria-label="Search the library"
              />
            </div>
            <Select value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Filter by category" className="w-44">
              <option value="">All categories</option>
              {categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </Select>
            <Select
              value={kind}
              onChange={(e) => setKind(e.target.value as '' | 'video' | 'image')}
              aria-label="Filter by type"
              className="w-36"
            >
              <option value="">Videos & photos</option>
              <option value="video">Videos</option>
              <option value="image">Photos</option>
            </Select>
          </div>
          {lib.isLoading ? (
            <LoadingBlock />
          ) : lib.error ? (
            <p className="text-sm text-danger">{errorMessage(lib.error)}</p>
          ) : !items.length ? (
            <p className="py-6 text-center text-sm text-muted">
              {lib.data?.total ? 'No items match the filters.' : 'No stock media uploaded yet.'}
            </p>
          ) : (
            <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {items.map((a) => (
                <li key={a.id} className="flex flex-col gap-2 rounded-xl border border-line p-2.5" data-testid={`library-item-${a.id}`}>
                  <Preview item={a} />
                  <div className="flex items-start gap-2">
                    {a.kind === 'IMAGE' ? (
                      <ImageIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-label="Photo" />
                    ) : (
                      <Film className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-label="Video" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium" title={a.title ?? ''}>
                        {a.title ?? a.originalName}
                      </p>
                      <p className="text-[11px] text-faint">
                        {a.width}x{a.height} · {orientation(a)}
                        {a.durationSeconds ? ` · ${seconds(a.durationSeconds)}` : ''} · {formatBytes(a.sizeBytes)}
                      </p>
                    </div>
                    {canEdit ? (
                      <div className="flex shrink-0">
                        <Button size="icon-sm" variant="ghost" onClick={() => setEditing(a)} aria-label={`Edit ${a.title ?? a.id}`}>
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button size="icon-sm" variant="ghost" onClick={() => setDeleting(a)} aria-label={`Delete ${a.title ?? a.id}`}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {a.category ? <Badge tone="accent">{a.category}</Badge> : null}
                    {a.tags.slice(0, 8).map((t) => (
                      <Badge key={t}>{t}</Badge>
                    ))}
                    {!a.tags.length && !a.category ? <Badge tone="warning">no tags</Badge> : null}
                  </div>
                  <p
                    className="line-clamp-2 text-[11px] text-muted"
                    title={`${a.license ?? ''}${a.attribution ? ` · ${a.attribution}` : ''}`}
                  >
                    Licence: {a.license}
                    {a.attribution ? ` · ${a.attribution}` : ''}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>
      <EditDialog item={editing} onClose={() => setEditing(null)} categories={categories} />
      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(v) => !v && setDeleting(null)}
        title="Remove from the media library?"
        description="Videos already rendered keep their own copy. Future runs will no longer use this file."
        confirmLabel="Remove"
        danger
        loading={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </div>
  );
}
