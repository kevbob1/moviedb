import type { RequestStatus } from './presentation';

/**
 * The complete set of legal Request status transitions.
 *
 * This module contains only the domain rules for the Request state machine;
 * persistence and write coordination live in `lifecycle.ts`.
 */
export const REQUEST_TRANSITIONS: Record<RequestStatus, RequestStatus[]> = {
  pending: ['downloading', 'fulfilled'],
  downloading: ['fulfilled'],
  fulfilled: [],
};

export const canTransition = (from: RequestStatus, to: RequestStatus): boolean => {
  return REQUEST_TRANSITIONS[from].includes(to);
};

export const getAllowedTransitions = (status: RequestStatus): RequestStatus[] => {
  return REQUEST_TRANSITIONS[status];
};

export class InvalidTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTransitionError';
  }
}

export interface TransitionSideEffects {
  status: RequestStatus;
  torrent_problem: string | null;
  resolved_at?: Date;
  suggestion_hash: string | null;
  suggestion_score: number | null;
  suggestion_computed_at: Date | null;
}

/**
 * Resolve all state-derived column values for a transition. The caller supplies
 * the clock so this rule remains deterministic and independent of persistence.
 */
export const resolveSideEffects = (
  to: RequestStatus,
  now: () => Date,
): TransitionSideEffects => {
  const base: TransitionSideEffects = {
    status: to,
    torrent_problem: null,
    suggestion_hash: null,
    suggestion_score: null,
    suggestion_computed_at: null,
  };
  if (to === 'fulfilled') {
    return { ...base, resolved_at: now() };
  }
  return base;
};
