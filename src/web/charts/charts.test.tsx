import { describe, expect, it } from 'vitest';
import { BarList, Legend, Sparkline, StackedBars, compactNumber, niceTicks, timeTicks, type StackSeries } from './index.js';
import { ChartsPreview } from './preview.js';

const render = async (node: unknown) => String(await (node as { toString(): string | Promise<string> }).toString());

const SERIES: StackSeries[] = [
  { key: 'error', label: 'Failed', tone: 'tone-error' },
  { key: 'success', label: 'Succeeded', tone: 'tone-success' },
];
const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 0);
const buckets = (vals: number[][]) => vals.map((values, i) => ({ start: T0 + i * H, end: T0 + (i + 1) * H, values }));

describe('niceTicks', () => {
  it('uses round steps from 0', () => {
    expect(niceTicks(7).values).toEqual([0, 2, 4, 6, 8]);
    expect(niceTicks(100).values).toEqual([0, 25, 50, 75, 100]);
    expect(niceTicks(1).values).toEqual([0, 1]);
  });
  it('gives huge counts nice compact ticks, one style per axis', () => {
    const t = niceTicks(123_456_789);
    expect(t.max).toBeGreaterThanOrEqual(123_456_789);
    for (const v of t.values) expect(v / 10 ** Math.floor(Math.log10(Math.max(v, 1)))).toSatisfy((m: number) => [0, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 7.5, 8, 9, 10].includes(m) || v === 0);
    expect(t.labels).toEqual(['0', '50M', '100M', '150M']);
    expect(niceTicks(9_000).labels.at(-1)).toBe('10K');
    expect(niceTicks(4_000).labels).toEqual(['0', '1,000', '2,000', '3,000', '4,000']);
  });
  it('is empty for zero, negative and non-finite', () => {
    for (const v of [0, -5, NaN, Infinity]) expect(niceTicks(v).values).toEqual([]);
  });
  it('compacts numbers', () => {
    expect([999, 1_200, 20_000, 1_500_000, 3e9].map(compactNumber)).toEqual(['999', '1.2K', '20K', '1.5M', '3B']);
  });
});

describe('timeTicks', () => {
  it('marks every 6 hours for hourly buckets, UTC', () => {
    const starts = Array.from({ length: 24 }, (_, i) => T0 + i * H);
    expect(timeTicks(starts, H).map((t) => t.label)).toEqual(['06:00', '12:00', '18:00']);
  });
  it('marks UTC midnights for 6-hour buckets', () => {
    const starts = Array.from({ length: 28 }, (_, i) => T0 - 6 * 24 * H + i * 6 * H);
    const labels = timeTicks(starts, 6 * H).map((t) => t.label);
    expect(labels).toEqual(['26 Nov', '27 Nov', '28 Nov', '29 Nov', '30 Nov', '1 Dec']);
  });
});

describe('StackedBars', () => {
  it('renders bars with no inline style, exact titles and an aria summary', async () => {
    const html = await render(<StackedBars series={SERIES} buckets={buckets([[1, 10], [0, 0], [2, 1_234]])} label="Workflows per hour" />);
    expect(html).not.toMatch(/style=/);
    expect(html).not.toMatch(/NaN|Infinity|undefined/);
    expect(html).toContain('role="img"');
    expect(html).toMatch(/aria-label="Workflows per hour, 1 Dec 00:00–03:00 UTC\. 1,247 in total: Failed 3, Succeeded 1,244\. Peak 1,236 at 1 Dec 02:00–03:00 UTC\."/);
    expect(html).toContain('preserveAspectRatio="none"');
    // Hover popover per bucket (HTML, absolutely positioned): time, then series top of the stack first.
    expect(html).not.toContain('<title>');
    expect(html).toMatch(/<span class="c-stack-tip" aria-hidden="true"><span class="c-stack-tip-time">1 Dec 02:00–03:00 UTC<\/span><span class="c-stack-tip-row tone-success">.*?Succeeded.*?1,234.*?<span class="c-stack-tip-row tone-error">.*?Failed.*?>2</);
    expect(html).toContain('c-stack-tip-row tone-error is-zero');
    expect(html.match(/class="c-stack-hot( is-end)?"/g)).toHaveLength(3);
    expect(html).toContain('class="c-stack-hot is-end"');
    expect(html).not.toContain('<a class="c-stack-hot'); // no hrefFor: hover only
    expect(html).toContain('class="c-stack-seg tone-error"');
    // fallback table
    expect(html).toContain('<table class="sr-only">');
    expect(html).toContain('<td>1,234</td>');
  });
  it('makes each bucket a link with its counts as the accessible name when hrefFor is given', async () => {
    const html = await render(
      <StackedBars series={SERIES} buckets={buckets([[1, 10], [0, 0]])} label="W" hrefFor={(b) => `/list?from=${b.start}&x=<y>`} linkHint="Open them" />,
    );
    expect(html).toContain(`<a class="c-stack-hot" href="/list?from=${T0}&amp;x=&lt;y&gt;" aria-label="1 Dec 00:00–01:00 UTC: Failed 1, Succeeded 10 (11 in total). Open them">`);
    expect(html.match(/<a class="c-stack-hot/g)).toHaveLength(1); // the empty bucket is not a link (no dead tab stop)
    expect(html).toContain('<span class="c-stack-hot is-end">');
    expect(html).not.toMatch(/style=/);
  });
  it('renders an empty state for an empty or all-zero dataset', async () => {
    for (const b of [[], buckets([[0, 0], [0, 0]])]) {
      const html = await render(<StackedBars series={SERIES} buckets={b} label="X" />);
      expect(html).toContain('c-chart-empty');
      expect(html).toContain('aria-label="X: no data in this range"');
      expect(html).not.toMatch(/NaN|<rect/);
    }
  });
  it('escapes labels', async () => {
    const evil: StackSeries[] = [{ key: 'a', label: '<script>alert(1)</script>', tone: 'tone-error' }];
    const html = await render(<StackedBars series={evil} buckets={buckets([[3]])} label={'"><img src=x>'} />);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });
  it('gives huge counts nice ticks', async () => {
    const html = await render(<StackedBars series={SERIES} buckets={buckets([[5, 87_000_000], [0, 120_000_000]])} label="Big" />);
    expect(html).toContain('>150M</text>');
    expect(html).not.toMatch(/NaN|e\+/);
  });
});

describe('Sparkline', () => {
  it('draws a line and area without inline styles', async () => {
    const html = await render(<Sparkline values={[1, 3, 2, 5]} label="Failed per hour" tone="tone-error" />);
    expect(html).toContain('<polyline');
    expect(html).not.toMatch(/style=|NaN/);
    expect(html).toContain('aria-label="Failed per hour: 4 points, low 1, high 5, latest 5"');
  });
  it('breaks the line at gaps and survives empty input', async () => {
    const gap = await render(<Sparkline values={[0.1, null, 0.2, 0.3]} label="Rate" />);
    expect(gap.match(/<path/g)).toHaveLength(2);
    for (const v of [[], [0, 0, 0], [null, null], [4]]) {
      const html = await render(<Sparkline values={v} label="Empty" />);
      expect(html).toContain('is-flat');
      expect(html).not.toMatch(/NaN|Infinity/);
    }
  });
});

describe('BarList and Legend', () => {
  it('renders SVG bars with clamped widths and escaped labels', async () => {
    const html = await render(
      <BarList
        label="Backlog"
        items={[
          { label: '<b>q</b>', value: '12', share: 1.7, shareText: '60%' },
          { label: 'zero', value: '0', share: 0 },
          { label: 'nan', value: '?', share: NaN, dim: true },
        ]}
      />,
    );
    expect(html).not.toMatch(/style=|NaN/);
    expect(html).toContain('&lt;b&gt;q&lt;/b&gt;');
    expect(html).toContain('<rect class="c-barlist-fill tone-accent" x="0" y="0" width="100" height="6">');
    expect(html.match(/c-barlist-fill/g)).toHaveLength(1);
    expect(html).toContain('c-barlist-row is-dim');
  });
  it('shows an empty state', async () => {
    expect(await render(<BarList label="x" items={[]} emptyText="No queues" />)).toContain('No queues');
  });
  it('legend uses tone swatches and text inks', async () => {
    const html = await render(<Legend items={[{ label: 'Failed', tone: 'tone-error', value: '3' }]} />);
    expect(html).toContain('class="c-legend-swatch tone-error"');
    expect(html).toContain('>3</span>');
  });
});

describe('ChartsPreview', () => {
  it('renders every chart without inline styles or NaN', async () => {
    const html = await render(<ChartsPreview now={Date.UTC(2026, 11, 1, 12, 30)} />);
    expect(html).not.toMatch(/style=|NaN|undefined/);
    for (const c of ['c-stack-plot', 'c-spark', 'c-barlist', 'c-legend', 'c-chart-empty']) expect(html).toContain(c);
  });
});
