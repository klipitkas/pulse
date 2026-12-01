// What the UI says about action support: per app (schema capabilities) and per button (status rules).
// Pure: callers pass capabilities and the workflow status.
import type { Capabilities } from '../sysdb/types.js';
import { statusMeta } from '../shared/status.js';
import { checkActionCapability } from './columns.js';
import { CANCEL_NOOP_STATUSES, DISABLED_REASON, RESUME_NOOP_STATUSES } from './plan.js';
import { ACTION_KINDS, type ActionKind } from './types.js';

/** What actions an app supports, in plain words (the schema detail is only for the collapsed "Details"). */
export interface AppActions {
  /** `partial`: some kinds work (fork arrived in an earlier schema than cancel/resume). */
  level: 'off' | 'all' | 'partial' | 'none';
  /** The kinds that work (empty for off/none). */
  available: ActionKind[];
  short: string;
  details: string[];
  tooltip?: string;
}

export interface ActionButtonState {
  kind: ActionKind;
  allowed: boolean;
  /** One plain sentence (tooltip and note). */
  reason?: string;
  /** Technical detail behind `reason` (e.g. the missing columns), shown collapsed. */
  detail?: string;
  why?: 'disabled' | 'capability' | 'status';
}

const NEEDS = 'Needs DBOS Python 3.7+ or TypeScript 5.7+';
const LANGUAGE: Record<string, string> = { py: 'Python', ts: 'TypeScript' };
const KIND_WORD: Record<ActionKind, string> = { cancel: 'cancel', resume: 'resume', fork: 'fork' };
const words = (ks: ActionKind[]) => ks.map((k) => KIND_WORD[k]).join(ks.length === 2 ? ' and ' : ', ');
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** App-level support from the schema. `enabled` is the server's PULSE_ACTIONS switch. */
export function presentCapabilities(caps: Capabilities, language: string | undefined, enabled = true): AppActions {
  if (!enabled) return { level: 'off', available: [], short: '', details: [] };
  const checks = ACTION_KINDS.map((kind) => ({ kind, cap: checkActionCapability(kind, caps) }));
  const available = checks.filter((c) => c.cap.ok).map((c) => c.kind);
  const details = checks.flatMap((c) => (c.cap.ok ? [] : [`${c.kind}: ${c.cap.reason}`]));
  if (available.length === ACTION_KINDS.length) return { level: 'all', available, short: '', details: [] };
  if (available.length > 0) {
    const missing = ACTION_KINDS.filter((k) => !available.includes(k));
    const only = available.length === 1 && available[0] === 'fork';
    const short = only
      ? 'Only fork is available for this app (DBOS TS 5.0–5.6 / Python 3.0–3.6). Cancel and resume need 5.7+ / 3.7+.'
      : `Only ${words(available)} ${available.length === 1 ? 'is' : 'are'} available for this app. ${sentence(words(missing))} ${missing.length === 1 ? 'needs' : 'need'} DBOS TypeScript 5.7+ / Python 3.7+.`;
    return { level: 'partial', available, short, details, tooltip: NEEDS };
  }
  const lang = language ? LANGUAGE[language] : undefined;
  return {
    level: 'none',
    available,
    short: `Actions aren't available for this app. It runs an older DBOS ${lang ? `${lang} ` : ''}version; cancel, resume and fork need DBOS Python 3.7+ / TypeScript 5.7+.`,
    details,
    tooltip: NEEDS,
  };
}

/** Button state without a full plan per kind: the server switch, the app's support (above) and plan.ts's status rules. */
export function buttonStates(app: AppActions, status: string): ActionButtonState[] {
  return ACTION_KINDS.map((kind) => {
    if (app.level === 'off') return { kind, allowed: false, reason: DISABLED_REASON, why: 'disabled' };
    if (!app.available.includes(kind)) return { kind, allowed: false, reason: app.tooltip ?? 'Needs a newer DBOS version', why: 'capability' };
    const label = statusMeta(status).label;
    if (kind === 'cancel' && CANCEL_NOOP_STATUSES.includes(status)) return { kind, allowed: false, reason: `This workflow has finished (${label}), so there is nothing to cancel.`, why: 'status' };
    if (kind === 'resume' && RESUME_NOOP_STATUSES.includes(status)) return { kind, allowed: false, reason: `This workflow has finished (${label}). Fork it to run it again.`, why: 'status' };
    return { kind, allowed: true };
  });
}
