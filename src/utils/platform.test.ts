import test from 'node:test';
import assert from 'node:assert/strict';
import { subscribeAppForegroundResume } from './platform';

test('subscribeAppForegroundResume deduplicates rapid visibilitychange + focus bursts and unsubscribes cleanly', () => {
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  let mockVisibility: DocumentVisibilityState = 'visible';

  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;

  (globalThis as unknown as { document: Partial<Document> }).document = {
    get visibilityState() {
      return mockVisibility;
    },
    addEventListener(type: string, cb: EventListenerOrEventListenerObject) {
      const set = docListeners.get(type) ?? new Set();
      set.add(cb as () => void);
      docListeners.set(type, set);
    },
    removeEventListener(type: string, cb: EventListenerOrEventListenerObject) {
      docListeners.get(type)?.delete(cb as () => void);
    },
  };
  (globalThis as unknown as { window: Partial<Window> }).window = {
    addEventListener(type: string, cb: EventListenerOrEventListenerObject) {
      const set = winListeners.get(type) ?? new Set();
      set.add(cb as () => void);
      winListeners.set(type, set);
    },
    removeEventListener(type: string, cb: EventListenerOrEventListenerObject) {
      winListeners.get(type)?.delete(cb as () => void);
    },
  };

  try {
    let clock = 1_000;
    let calls = 0;
    const unsubscribe = subscribeAppForegroundResume(
      () => {
        calls++;
      },
      { cooldownMs: 250, now: () => clock }
    );

    const emitVisibility = (state: DocumentVisibilityState) => {
      mockVisibility = state;
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    };
    const emitFocus = () => {
      for (const fn of winListeners.get('focus') ?? []) fn();
    };

    emitVisibility('hidden');
    assert.equal(calls, 0);

    emitVisibility('visible');
    clock += 50;
    emitFocus();
    assert.equal(calls, 1);

    clock += 300;
    emitFocus();
    assert.equal(calls, 2);

    unsubscribe();
    clock += 500;
    emitVisibility('visible');
    emitFocus();
    assert.equal(calls, 2);
  } finally {
    if (originalDocument === undefined) {
      delete (globalThis as unknown as { document?: Document }).document;
    } else {
      (globalThis as unknown as { document: Document }).document = originalDocument;
    }
    if (originalWindow === undefined) {
      delete (globalThis as unknown as { window?: Window }).window;
    } else {
      (globalThis as unknown as { window: Window }).window = originalWindow;
    }
  }
});
