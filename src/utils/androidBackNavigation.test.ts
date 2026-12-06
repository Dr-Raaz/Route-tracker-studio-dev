import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dispatchAndroidBack,
  registerAndroidBackHandler,
} from './androidBackNavigation';

test('Android Back handlers run from highest priority to lowest', () => {
  const calls: string[] = [];
  const removeLow = registerAndroidBackHandler(() => {
    calls.push('low');
    return false;
  }, 1);
  const removeHigh = registerAndroidBackHandler(() => {
    calls.push('high');
    return true;
  }, 20);
  const removeMiddle = registerAndroidBackHandler(() => {
    calls.push('middle');
    return true;
  }, 10);

  try {
    assert.equal(dispatchAndroidBack(), true);
    assert.deepEqual(calls, ['high']);
  } finally {
    removeLow();
    removeHigh();
    removeMiddle();
  }
});

test('Android Back dispatch continues until a handler consumes the action', () => {
  const calls: string[] = [];
  const removeTop = registerAndroidBackHandler(() => {
    calls.push('top');
    return false;
  }, 20);
  const removeBottom = registerAndroidBackHandler(() => {
    calls.push('bottom');
    return true;
  }, 10);

  try {
    assert.equal(dispatchAndroidBack(), true);
    assert.deepEqual(calls, ['top', 'bottom']);
  } finally {
    removeTop();
    removeBottom();
  }
});

test('Android Back dispatch returns false when no handler consumes it', () => {
  const remove = registerAndroidBackHandler(() => false, 1);
  try {
    assert.equal(dispatchAndroidBack(), false);
  } finally {
    remove();
  }
});
