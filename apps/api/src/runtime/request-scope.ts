import { AsyncLocalStorage } from 'node:async_hooks';

export type DeferredTask = { label: string; run: () => Promise<unknown> };

/**
 * What a request found when it asked the database (D-76). `closed`: the site moves or has moved to another one.
 * `unreachable`: it got no connection at all. In both cases nothing was done for it.
 */
export type DatabaseFound = 'not asked' | 'reached' | 'unreachable' | 'closed';

/** What belongs to the request that is being answered, wherever in the code it is. */
export interface RequestScope {
  /** Work that follows its response (DeferredTasks). */
  tasks: DeferredTask[];
  database: DatabaseFound;
}

export const requestScope = new AsyncLocalStorage<RequestScope>();

/** Both are also said for a query whose failure the code around it deals with by itself. */
export function markDatabaseClosed(): void {
  const scope = requestScope.getStore();
  if (scope) scope.database = 'closed';
}

export function markDatabaseConnection(had: boolean): void {
  const scope = requestScope.getStore();
  if (!scope || scope.database === 'closed') return;
  if (had) scope.database = 'reached';
  else if (scope.database === 'not asked') scope.database = 'unreachable';
}
