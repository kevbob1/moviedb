import { enqueueInTx } from '@/lib/jobs';

import { createRequestService, type RequestService } from './repository';

/**
 * The jobs module's transaction verb, reached through the service composer.
 * The call is deferred so binding the dependency does not depend on which of
 * the two module bodies finishes evaluating first.
 */
export const requestService: RequestService = createRequestService({
  enqueueJob: (tx, type, payload) => enqueueInTx(tx, type, payload),
});
