import { useEffect, useRef } from 'react';

type AndroidBackHandler = () => boolean;

const handlers = new Map<number, { priority: number; handler: AndroidBackHandler }>();
let nextHandlerId = 0;

/**
 * Registers a screen-level Android Back action.
 * Return true from the handler when the current screen consumed the Back action.
 */
export function registerAndroidBackHandler(handler: AndroidBackHandler, priority = 0): () => void {
  const id = ++nextHandlerId;
  handlers.set(id, { priority, handler });

  return () => {
    handlers.delete(id);
  };
}

/**
 * Dispatches Back to the most recently mounted active screen first.
 * Returns true when a screen handled the action.
 */
export function dispatchAndroidBack(): boolean {
  const activeHandlers = Array.from(handlers.values())
    .sort((a, b) => b.priority - a.priority);

  for (const entry of activeHandlers) {
    if (entry.handler()) return true;
  }

  return false;
}

/**
 * React hook for screens with their own visible Back button.
 */
export function useAndroidBackHandler(
  handler: AndroidBackHandler,
  enabled = true,
  priority = 0
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled) return;
    return registerAndroidBackHandler(() => handlerRef.current(), priority);
  }, [enabled, priority]);
}
