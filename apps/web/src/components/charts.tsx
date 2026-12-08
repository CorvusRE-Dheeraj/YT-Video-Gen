import { BarChart3, Table2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Card, CardHeader, Button } from './ui/primitives';

/**
 * Chart kit. Colors come from validated CSS tokens (--chart-*), marks are thin
 * with 4px rounded data ends and a 2px surface gap, grids are solid hairlines,
 * every chart has a hover tooltip and a table-view twin, and charts with two or
 * more series always show a legend.
 */

export interface SeriesDef<K extends string = string> {
  key: K;
  label: string;
  color: string;
}

const axisProps = {
  stroke: 'var(--line)',
  tick: { fill: 'var(--chart-axis)', fontSize: 12 },
  tickLine: false,
  axisLine: { stroke: 'var(--line)' },
} as const;

function ChartTooltip({
  active,
  payload,
  label,
  format,
  labelFormat,
}: {
  active?: boolean;
  payload?: { dataKey: string; value: number; color: string; name: string }[];
  label?: string;
  format: (v: number) => string;
  labelFormat?: (l: string) => string;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-lg border border-line bg-surface-2 px-3 py-2 text-xs shadow-lg">
      <p className="mb-1 font-medium text-fg">{labelFormat ? labelFormat(String(label)) : label}</p>
      {payload.map((p) => (
        <p key={p.dataKey} className="flex items-center gap-2 text-muted">
          <span className="h-2 w-2 rounded-sm" style={{ background: p.color }} aria-hidden />
          {p.name}: <span className="tabular-nums text-fg">{format(p.value)}</span>
        </p>
      ))}
    </div>
  );
}

export function Legend({ series }: { series: SeriesDef[] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label="Legend">
      {series.map((s) => (
        <li key={s.key} className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-sm" style={{ background: s.color }} aria-hidden />
          {s.label}
        </li>
      ))}
    </ul>
  );
}

export function ChartCard<T extends Record<string, unknown>>({
  title,
  description,
  data,
  columns,
  children,
  actions,
}: {
  title: string;
  description?: ReactNode;
  data: T[];
  columns: { key: keyof T & string; label: string; format?: (v: unknown) => string }[];
  children: ReactNode;
  actions?: ReactNode;
}) {
  const [table, setTable] = useState(false);
  return (
    <Card>
      <CardHeader
        title={title}
        description={description}
        actions={
          <>
            {actions}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-pressed={table}
              aria-label={table ? 'Show chart' : 'Show table'}
              onClick={() => setTable((v) => !v)}
            >
              {table ? <BarChart3 className="h-4 w-4" /> : <Table2 className="h-4 w-4" />}
            </Button>
          </>
        }
      />
      <div className="p-4 sm:p-5">
        {table ? (
          <div className="max-h-72 overflow-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-surface text-left text-muted">
                <tr>
                  {columns.map((c) => (
                    <th key={c.key} className="py-1.5 pr-3 font-medium">
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {data.map((row, i) => (
                  <tr key={i} className="border-t border-line">
                    {columns.map((c) => (
                      <td key={c.key} className="py-1.5 pr-3">
                        {c.format ? c.format(row[c.key]) : String(row[c.key] ?? '')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          children
        )}
      </div>
    </Card>
  );
}

/** Bars over a category axis; stacked when `stacked` (series order = stack order, bottom first). */
export function BarSeriesChart<T extends Record<string, unknown>>({
  data,
  xKey,
  series,
  stacked,
  height = 220,
  format = (v) => String(v),
  xFormat,
  layout = 'horizontal',
}: {
  data: T[];
  xKey: keyof T & string;
  series: SeriesDef[];
  stacked?: boolean;
  height?: number;
  format?: (v: number) => string;
  xFormat?: (v: string) => string;
  layout?: 'horizontal' | 'vertical';
}) {
  const vertical = layout === 'vertical';
  const categoryKey: string = xKey;
  return (
    <div>
      {series.length > 1 ? (
        <div className="mb-3">
          <Legend series={series} />
        </div>
      ) : null}
      <div style={{ height }}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={data as Record<string, unknown>[]}
            layout={vertical ? 'vertical' : 'horizontal'}
            margin={{ top: 4, right: 8, bottom: 0, left: vertical ? 8 : -12 }}
            barCategoryGap={vertical ? 6 : '22%'}
          >
            <CartesianGrid stroke="var(--grid)" vertical={vertical} horizontal={!vertical} />
            {vertical ? (
              <>
                <XAxis type="number" {...axisProps} tickFormatter={(v: number) => format(v)} allowDecimals={false} />
                <YAxis type="category" dataKey={categoryKey} {...axisProps} width={110} />
              </>
            ) : (
              <>
                <XAxis dataKey={categoryKey} {...axisProps} tickFormatter={xFormat} minTickGap={12} />
                <YAxis {...axisProps} allowDecimals={false} tickFormatter={(v: number) => format(v)} width={48} />
              </>
            )}
            <Tooltip
              cursor={{ fill: 'var(--surface-2)', stroke: 'none' }}
              content={<ChartTooltip format={format} {...(xFormat ? { labelFormat: xFormat } : {})} />}
            />
            {series.map((s, i) => {
              const top = !stacked || i === series.length - 1;
              const radius: [number, number, number, number] = top ? (vertical ? [0, 4, 4, 0] : [4, 4, 0, 0]) : [0, 0, 0, 0];
              return (
                <Bar
                  key={s.key}
                  dataKey={s.key}
                  name={s.label}
                  fill={s.color}
                  {...(stacked ? { stackId: 'stack' } : {})}
                  radius={radius}
                  stroke="var(--surface)"
                  strokeWidth={stacked ? 2 : 0}
                  maxBarSize={vertical ? 18 : 28}
                  isAnimationActive={false}
                />
              );
            })}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

/** A KPI tile: the number is the chart. */
export function StatTile({
  label,
  value,
  hint,
  icon,
  tone,
  to,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  icon?: ReactNode;
  tone?: 'default' | 'danger' | 'success' | 'warning';
  to?: string;
}) {
  const toneClass =
    tone === 'danger' ? 'text-danger' : tone === 'success' ? 'text-success' : tone === 'warning' ? 'text-warning' : 'text-fg';
  const chipClass =
    tone === 'danger'
      ? 'bg-danger/12 text-danger'
      : tone === 'success'
        ? 'bg-success/12 text-success'
        : tone === 'warning'
          ? 'bg-warning/12 text-warning'
          : 'bg-surface-2 text-muted';
  const body = (
    <Card className={`flex h-full flex-col p-4 transition-colors sm:p-5 ${to ? 'hover:border-line-strong' : ''}`}>
      <div className="flex items-start justify-between gap-2">
        <span className="text-[13px] font-medium leading-snug text-muted">{label}</span>
        {icon ? <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${chipClass}`}>{icon}</span> : null}
      </div>
      <div className={`mt-1 text-[28px] font-semibold leading-tight tracking-tight tabular-nums ${toneClass}`}>{value}</div>
      {hint ? <div className="mt-auto pt-1.5 text-xs leading-snug text-faint">{hint}</div> : null}
    </Card>
  );
  return to ? (
    <Link to={to} className="block">
      {body}
    </Link>
  ) : (
    body
  );
}

export const shortDate = (d: string) => {
  const dt = new Date(`${d}T00:00:00Z`);
  return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
};
