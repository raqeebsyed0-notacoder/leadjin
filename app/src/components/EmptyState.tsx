import type { ReactNode } from 'react';

export interface EmptyStateProps {
  /** Short headline — what the screen does not have yet. */
  title: string;
  /** Secondary line: what to do next, or why the list is empty. */
  description?: string;
  /** Optional primary action. Renders only when both this and onAction are set. */
  actionLabel?: string;
  onAction?: () => void;
  /** Any node, e.g. a lucide-react icon. */
  icon?: ReactNode;
  /** Tighter padding for a list panel inside a larger layout. */
  compact?: boolean;
  /** Extra classes merged onto the root element. */
  className?: string;
  /** Overrides the DOM test id; default `empty-state`. */
  testId?: string;
}

/**
 * The one first-run / zero-row empty state used by every list surface.
 *
 * It is deliberately presentational: the caller localises the strings and owns
 * the condition. It never invents data — it only says, clearly, that the list
 * is empty and what to do next.
 */
export const EmptyState = ({
  title,
  description,
  actionLabel,
  onAction,
  icon,
  compact = false,
  className = '',
  testId = 'empty-state',
}: EmptyStateProps) => {
  const hasAction = Boolean(actionLabel && onAction);

  return (
    <div
      role="status"
      data-testid={testId}
      className={[
        'flex flex-col items-center justify-center text-center',
        'rounded-2xl border border-dashed border-app-border/25 bg-app-bg/30',
        compact ? 'px-3 py-3' : 'px-4 py-6',
        'text-app-muted/80',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {icon ? <div className="mb-2 text-app-muted/50">{icon}</div> : null}
      <p className="type-caption text-xs font-bold uppercase tracking-[0.2em] opacity-80">{title}</p>
      {description ? <p className="mt-1 max-w-sm text-sm leading-relaxed opacity-70">{description}</p> : null}
      {hasAction ? (
        <button
          type="button"
          onClick={onAction}
          className="mt-3 inline-flex items-center gap-2 rounded-xl bg-app-accent px-4 py-2 text-sm font-medium text-app-bg transition-opacity hover:opacity-90"
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
};