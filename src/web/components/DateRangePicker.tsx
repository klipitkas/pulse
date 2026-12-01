import { MONTHS } from '../format.js';
import { Button } from './Button.js';
import { DateRange } from './DateRange.js';

/**
 * Popover content for a custom time range: From/To fields, a note, and Apply. Used as the
 * `popover` of a SegmentedControl option (the list's "Custom" range).
 */
export function DateRangePicker(props: { from: string; to: string; tz?: string }) {
  return (
    <div class="date-picker">
      <DateRange from={{ name: 'from', value: props.from }} to={{ name: 'to', value: props.to }} tz={props.tz} />
      <div class="date-picker-foot">
        <p class="menu-note">Times are {props.tz ?? 'UTC'}.</p>
        <Button variant="primary" type="submit" class="btn-fixed">
          Apply
        </Button>
      </div>
    </div>
  );
}


/** Compact label for a custom range: "1 Dec 10:00 – 12:00", "From 1 Dec 10:00", "Until …". Mirrored in pulse.js. */
export function customRangeLabel(from?: string, to?: string): string | undefined {
  const parts = (v: string) => {
    const [d = '', t = ''] = v.split('T');
    const [, m, day] = d.split('-');
    return { day: `${Number(day)} ${MONTHS[Number(m) - 1] ?? ''}`, time: t.slice(0, 5) };
  };
  if (from && to) {
    const a = parts(from);
    const b = parts(to);
    return a.day === b.day ? `${a.day} ${a.time} – ${b.time}` : `${a.day} ${a.time} – ${b.day} ${b.time}`;
  }
  if (from) return `From ${parts(from).day} ${parts(from).time}`;
  if (to) return `Until ${parts(to).day} ${parts(to).time}`;
  return undefined;
}
