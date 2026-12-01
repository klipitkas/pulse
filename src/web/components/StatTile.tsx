import { Sparkline } from '../charts/index.js';
import type { StatTile as StatTileVM } from '../viewmodels/index.js';
import { Icon } from './Icon.js';

/**
 * Overview tile: a toned icon and label; the value (ink) with a sparkline in the same tone; then the
 * delta vs the previous period (green/red by good/bad) or a hint. The sparkline slot and the hint
 * line are always reserved, so tiles align and live updates never shift anything.
 */
export function StatTile(props: { tile: StatTileVM }) {
  const t = props.tile;
  const deltaClass = t.delta ? `c-tile-delta is-${t.delta.good === null ? 'neutral' : t.delta.good ? 'good' : 'bad'}` : '';
  return (
    <div class={`c-tile ${t.tone}`}>
      <span class="c-tile-label">
        <Icon name={t.icon} class="c-tile-icon" />
        <span class="c-tile-label-text">{t.label}</span>
      </span>
      <div class="c-tile-main">
        <span class="c-tile-value num">{t.valueText}</span>
        {t.trend ? <Sparkline values={t.trend} label={`${t.label} per bucket`} tone={t.tone} /> : <svg class="c-spark is-none" viewBox="0 0 100 24" aria-hidden="true"></svg>}
      </div>
      <span class="c-tile-hint">
        {t.delta && <span class={deltaClass}>{t.delta.text}</span>} {t.delta ? t.delta.vs : (t.hint ?? '')}
      </span>
    </div>
  );
}
