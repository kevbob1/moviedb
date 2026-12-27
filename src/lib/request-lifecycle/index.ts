export { createRequestService } from './repository';
export type {
  EnqueueJob,
  RequestService,
  RequestServiceDeps,
  RequestLifecycle,
  RequestIntake,
  RequestJobSync,
  RequestReads,
  SuggestionEntry,
  SyncDecision,
  AutoLinkEntry,
} from './repository';

/**
 * Server barrier for the request-lifecycle module.
 *
 * Client components import UI vocabulary from `./presentation`, server code
 * uses this barrier, and `./lifecycle` owns the write path.
 */
export {
  STATUS_CONFIG,
  actionToButtonVariant,
  canCancel,
  getAvailableActions,
  statusToPill,
  toRequestModel,
  validateCreateRequestInput,
  validateRequestedBy,
} from './presentation';
export type {
  ActionKind,
  ButtonVariant,
  CreateRequestInput,
  PillVariant,
  Request,
  RequestAction,
  RequestStatus,
  StatusConfig,
  ValidationResult,
} from './presentation';

export {
  REQUEST_TRANSITIONS,
  canTransition,
  getAllowedTransitions,
  InvalidTransitionError,
  resolveSideEffects,
} from './fsm';

