import { AsyncLocalStorage } from "node:async_hooks";

// Entered only by the isolated guest deployment after session authentication.
export const demoBinding = new AsyncLocalStorage<{
  userId: string;
  workspaceId: string;
  key: string;
  isActive(): boolean;
}>();
