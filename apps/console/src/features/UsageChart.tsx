import { useId } from 'react';

export interface ChartPoint {
  day: string;
  value: number;
}

/**
 * Small line chart of one daily series (T7.40): an SVG with a text summary as its accessible name and the figures in a
 * visually hidden table. The line uses the theme's primary colour; no colour-only encoding (one series per chart).
 */
export function UsageChart({ title, points, format }: { title: string; points: ChartPoint[]; format: (v: number) => string }) {
  const id = useId();
  if (points.length === 0) return <p className="m-0 text-sm text-muted">No usage recorded yet.</p>;
  const W = 400;
  const H = 110;
  const pad = { l: 8, r: 8, t: 8, b: 8 };
  const values = points.map((p) => p.value);
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const x = (i: number) => pad.l + (points.length === 1 ? (W - pad.l - pad.r) / 2 : (i * (W - pad.l - pad.r)) / (points.length - 1));
  const y = (v: number) => pad.t + (1 - (v - min) / (max - min || 1)) * (H - pad.t - pad.b);
  const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const area = `${line} L${x(points.length - 1).toFixed(1)},${H - pad.b} L${x(0).toFixed(1)},${H - pad.b} Z`;
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const summary = `${title}: ${format(first.value)} on ${first.day} to ${format(last.value)} on ${last.day}, peak ${format(max)}`;
  return (
    <figure className="m-0 flex flex-col gap-1" aria-labelledby={`${id}-cap`}>
      <figcaption id={`${id}-cap`} className="flex justify-between text-sm">
        <span className="font-medium text-ink">{title}</span>
        <span className="text-muted">
          {format(last.value)} <span className="sr-only">on {last.day}</span>
        </span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary} className="w-full h-28 bg-canvas rounded-control border border-subtle">
        <path d={area} fill="var(--color-primary)" opacity="0.12" />
        <path d={line} fill="none" stroke="var(--color-primary)" strokeWidth="2" strokeLinejoin="round" />
        <circle cx={x(points.length - 1)} cy={y(last.value)} r="3.5" fill="var(--color-primary)" />
      </svg>
      <div className="flex justify-between text-xs text-muted" aria-hidden="true">
        <span>{first.day}</span>
        <span>{last.day}</span>
      </div>
      <table className="sr-only">
        <caption>{title} by day</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Value</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.day}>
              <th scope="row">{p.day}</th>
              <td>{format(p.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
