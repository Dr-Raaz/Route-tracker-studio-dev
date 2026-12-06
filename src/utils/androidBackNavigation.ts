import { useEffect, useRef } from 'react';

type AndroidBackHandler = () => boolean;

const handlers = new Map<number, AndroidBackHandler>();
let nextHandlerId = 0;

/**
 * Registers a screen-level Android Back action.
 * Return true from the handler when the current screen consumed the Back action.
 */
export function registerAndroidBackHandler(handler: AndroidBackHandler): () => void {
  const id = ++nextHandlerId;
  handlers.set(id, handler);

  return () => {
    handlers.delete(id);
  };
}

/**
 * Dispatches Back to the most recently mounted active screen first.
 * Returns true when a screen handled the action.
 */
export function dispatchAndroidBack(): boolean {
  const activeHandlers = Array.from(handlers.entries()).reverse();

  for (const [, handler] of activeHandlers) {
    if (handler()) return true;
  }

  return false;
}

/**
 * React hook for screens with their own visible Back button.
 */
export function useAndroidBackHandler(
  handler: AndroidBackHandler,
  enabled = true
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled) return;
    return registerAndroidBackHandler(() => handlerRef.current());
  }, [enabled]);
}
