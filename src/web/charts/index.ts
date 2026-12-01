// Server-rendered SVG charts (hono/jsx). No client JS, no inline styles; colour comes from the
// shared `.tone-*` classes in pulse.css (Charts section).
export { BarList, type BarListItem, type BarListProps } from './BarList.js';
export { Legend, type LegendItem } from './Legend.js';
export { Meter } from './Meter.js';
export { compactNumber, niceTicks, timeTicks, utcClock, utcDay, utcRange, type Ticks, type TimeTick } from './scale.js';
export { Sparkline, type SparklineProps } from './Sparkline.js';
export { StackedBars, type StackBucket, type StackedBarsProps, type StackSeries } from './StackedBars.js';
