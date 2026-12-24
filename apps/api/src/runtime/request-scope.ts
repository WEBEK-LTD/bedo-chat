import { AsyncLocalStorage } from 'node:async_hooks';

export type DeferredTask = { label: string; run: () => Promise<unknown> };

/** What belongs to the request that is being answered, wherever in the code it is. */
export interface RequestScope {
  /** Work that follows its response (DeferredTasks). */
  tasks: DeferredTask[];
  /** A query of it found the database closed, because the site moves or has moved to another one (D-76). */
  databaseClosed: boolean;
}

export const requestScope = new AsyncLocalStorage<RequestScope>();

/** Also said for a query whose failure the code around it deals with by itself. */
export function markDatabaseClosed(): void {
  const scope = requestScope.getStore();
  if (scope) scope.databaseClosed = true;
}
