/**
 * alerts.ts — alert rules as data, evaluated purely against a metrics
 * snapshot (LJ-14.2). No server, socket, timer or database is involved:
 * `evaluateAlerts(snapshot, rules)` maps a snapshot to a per-rule verdict,
 * which is what lets the drill prove "alert fires" in a unit test with an
 * injected metric value on a host where no port may be bound.
 *
 * `window` is carried as data for whoever schedules evaluation (e.g. "5m"):
 * the snapshot already aggregates the process lifetime, so this pure
 * evaluator compares the current value and does not time-travel.
 *
 * A metric that has never been set (e.g. queue_depth before any poller
 * runs) evaluates to `ok` with value null — an absent gauge must never fire.
 */
import type { MetricsSnapshot } from './metrics.js';

export type AlertComparison = '>' | '>=' | '<' | '<=' | '==' | '!=';

export interface AlertRule {
  name: string;
  /** Metric key in the snapshot `values` map, e.g. `error_rate`, `errors.internal_error`. */
  metric: string;
  comparison: AlertComparison;
  threshold: number;
  /** Evaluation window label, e.g. `5m`. Carried as data; see module header. */
  window: string;
}

export const DEFAULT_ALERT_RULES: AlertRule[] = [
  { name: 'error_rate_high', metric: 'error_rate', comparison: '>', threshold: 0.1, window: '5m' },
  { name: 'internal_errors', metric: 'errors.internal_error', comparison: '>', threshold: 0, window: '5m' },
  { name: 'not_ready', metric: 'readiness', comparison: '==', threshold: 0, window: '1m' },
  { name: 'queue_depth_high', metric: 'queue_depth', comparison: '>', threshold: 100, window: '5m' },
];

export interface AlertEvaluation {
  name: string;
  metric: string;
  comparison: AlertComparison;
  threshold: number;
  window: string;
  /** The breaching value, or null when the metric has never been set. */
  value: number | null;
  firing: boolean;
  status: 'firing' | 'ok';
}

/** Looks a metric up in a snapshot's flat values map; null when unset. */
export function metricValue(snapshot: MetricsSnapshot, metric: string): number | null {
  const value = snapshot.values?.[metric];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function compare(value: number, comparison: AlertComparison, threshold: number): boolean {
  switch (comparison) {
    case '>':
      return value > threshold;
    case '>=':
      return value >= threshold;
    case '<':
      return value < threshold;
    case '<=':
      return value <= threshold;
    case '==':
      return value === threshold;
    case '!=':
      return value !== threshold;
  }
}

/** Pure: same snapshot + same rules in, same verdicts out. No I/O. */
export function evaluateAlerts(
  snapshot: MetricsSnapshot,
  rules: AlertRule[] = DEFAULT_ALERT_RULES,
): AlertEvaluation[] {
  return rules.map((rule) => {
    const value = metricValue(snapshot, rule.metric);
    const firing = value !== null && compare(value, rule.comparison, rule.threshold);
    return {
      name: rule.name,
      metric: rule.metric,
      comparison: rule.comparison,
      threshold: rule.threshold,
      window: rule.window,
      value,
      firing,
      status: firing ? ('firing' as const) : ('ok' as const),
    };
  });
}

/**
 * Renders one evaluation as exactly one line, e.g.
 * `ALERT firing not_ready metric=readiness value=0 == 0 window=1m`
 */
export function formatAlertLine(evaluation: AlertEvaluation): string {
  const value = evaluation.value === null ? 'unset' : String(evaluation.value);
  return `ALERT ${evaluation.status} ${evaluation.name} metric=${evaluation.metric} value=${value} ${evaluation.comparison} ${evaluation.threshold} window=${evaluation.window}`;
}
