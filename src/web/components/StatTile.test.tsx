import { describe, expect, it } from 'vitest';
import type { StatTile as StatTileVM } from '../viewmodels/index.js';
import { StatTile } from './StatTile.js';

const render = async (node: unknown) => String(await (node as { toString(): string | Promise<string> }).toString());
const tile = (o: Partial<StatTileVM> = {}): StatTileVM => ({ key: 'failed', label: 'Failed', value: 3, valueText: '3', icon: 'x-circle', tone: 'tone-error', ...o });

describe('StatTile', () => {
  it('shows a toned icon before the label and a sparkline in the same tone from 2 points', async () => {
    const html = await render(<StatTile tile={tile({ trend: [0, 3] })} />);
    expect(html).toMatch(/^<div class="c-tile tone-error"><span class="c-tile-label"><svg class="c-tile-icon"[^>]*>.*?<\/svg><span class="c-tile-label-text">Failed<\/span>/);
    expect(html).toContain('<svg class="c-spark tone-error"');
    expect(html).toContain('<polyline class="c-spark-line"');
    expect(html).not.toMatch(/style=/);
  });
  it('keeps the sparkline slot and the hint line when there is no trend and no delta', async () => {
    const html = await render(<StatTile tile={tile({ key: 'running', label: 'Running now', icon: 'activity', tone: 'tone-pending' })} />);
    expect(html).toContain('<svg class="c-spark is-none"');
    expect(html).toContain('<span class="c-tile-hint">');
  });
  it('colours the delta by good/bad and keeps "vs previous" muted', async () => {
    const bad = await render(<StatTile tile={tile({ delta: { value: 0.5, text: '+50.0%', direction: 'up', good: false, vs: 'vs previous 24h' } })} />);
    expect(bad).toMatch(/<span class="c-tile-delta is-bad">\+50\.0%<\/span> vs previous 24h/);
    const good = await render(<StatTile tile={tile({ delta: { value: -0.5, text: '−50.0%', direction: 'down', good: true, vs: 'vs previous 24h' } })} />);
    expect(good).toContain('<span class="c-tile-delta is-good">');
  });
});
