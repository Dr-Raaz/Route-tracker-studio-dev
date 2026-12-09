import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyOptimisticReactionToggle,
  canToggleReaction,
  computeReactionOverlayPosition,
  countMyReactions,
  FULL_EMOJI_CATALOG,
  MAX_REACTIONS_PER_USER_PER_MESSAGE,
  normalizeMessageReactions,
  QUICK_REACTION_EMOJIS,
  sanitizeReactionEmoji,
  searchEmojiCatalog,
} from './messageReactionsLogic';

test('QUICK_REACTION_EMOJIS and MAX_REACTIONS_PER_USER_PER_MESSAGE match Telegram-style reaction contract', () => {
  assert.deepEqual(QUICK_REACTION_EMOJIS, ['❤️', '😂', '😮', '😢', '👍', '👎']);
  assert.equal(MAX_REACTIONS_PER_USER_PER_MESSAGE, 3);
  assert.ok(FULL_EMOJI_CATALOG.length >= 40);
});

test('sanitizeReactionEmoji trims valid emojis and rejects blanks, whitespace, and oversized strings', () => {
  assert.equal(sanitizeReactionEmoji(' ❤️ '), '❤️');
  assert.equal(sanitizeReactionEmoji('👍'), '👍');
  assert.equal(sanitizeReactionEmoji(''), null);
  assert.equal(sanitizeReactionEmoji('   '), null);
  assert.equal(sanitizeReactionEmoji('a b'), null);
  assert.equal(sanitizeReactionEmoji('x'.repeat(33)), null);
  assert.equal(sanitizeReactionEmoji(null), null);
});

test('normalizeMessageReactions parses snake_case and camelCase summaries and merges duplicates', () => {
  const parsed = normalizeMessageReactions([
    { emoji: '❤️', count: 2, reacted_by_me: true },
    { emoji: ' 😂 ', count: '1', reactedByMe: false },
    { emoji: '😂', count: 1, reactedByMe: true },
    { emoji: '   ', count: 5, reacted_by_me: true },
    { emoji: '🔥', count: 0, reacted_by_me: true },
    null,
  ]);

  assert.deepEqual(parsed, [
    { emoji: '❤️', count: 2, reactedByMe: true },
    { emoji: '😂', count: 2, reactedByMe: true },
  ]);
  assert.deepEqual(normalizeMessageReactions(null), []);
});

test('applyOptimisticReactionToggle enforces max 3 distinct reactions silently and supports toggling', () => {
  let state = applyOptimisticReactionToggle([], '❤️');
  assert.equal(state.changed, true);
  assert.equal(state.action, 'added');

  state = applyOptimisticReactionToggle(state.reactions, '😂');
  assert.equal(state.changed, true);
  state = applyOptimisticReactionToggle(state.reactions, '🔥');
  assert.equal(state.changed, true);
  assert.equal(countMyReactions(state.reactions), 3);

  // 4th distinct emoji silently does nothing without throwing or mutating
  assert.equal(canToggleReaction(state.reactions, '👍'), false);
  const blocked = applyOptimisticReactionToggle(state.reactions, '👍');
  assert.equal(blocked.changed, false);
  assert.equal(blocked.action, 'limit_reached');
  assert.deepEqual(blocked.reactions, state.reactions);

  // Already-selected reaction can still be toggled off, freeing a slot for another emoji
  assert.equal(canToggleReaction(state.reactions, '😂'), true);
  const removed = applyOptimisticReactionToggle(state.reactions, '😂');
  assert.equal(removed.changed, true);
  assert.equal(removed.action, 'removed');
  assert.equal(countMyReactions(removed.reactions), 2);
  assert.deepEqual(
    removed.reactions.map((r) => r.emoji),
    ['❤️', '🔥']
  );

  const addedFourthNowThird = applyOptimisticReactionToggle(removed.reactions, '👍');
  assert.equal(addedFourthNowThird.changed, true);
  assert.equal(addedFourthNowThird.action, 'added');
  assert.equal(countMyReactions(addedFourthNowThird.reactions), 3);
});

test('applyOptimisticReactionToggle preserves peer reaction counts when adding and removing own reaction', () => {
  const initial = [{ emoji: '😮', count: 1, reactedByMe: false }];
  const added = applyOptimisticReactionToggle(initial, '😮');
  assert.equal(added.action, 'added');
  assert.deepEqual(added.reactions, [{ emoji: '😮', count: 2, reactedByMe: true }]);

  const removed = applyOptimisticReactionToggle(added.reactions, '😮');
  assert.equal(removed.action, 'removed');
  assert.deepEqual(removed.reactions, [{ emoji: '😮', count: 1, reactedByMe: false }]);
});

test('searchEmojiCatalog filters by label, keywords, category, and emoji glyph', () => {
  assert.equal(searchEmojiCatalog('').length, FULL_EMOJI_CATALOG.length);
  const fireResults = searchEmojiCatalog('lit');
  assert.ok(fireResults.some((item) => item.emoji === '🔥'));

  const gpsResults = searchEmojiCatalog('location');
  assert.ok(gpsResults.some((item) => item.emoji === '📍'));

  const directGlyph = searchEmojiCatalog('🚀');
  assert.equal(directGlyph.length, 1);
  assert.equal(directGlyph[0].emoji, '🚀');

  assert.deepEqual(searchEmojiCatalog('zzzz_no_such_emoji'), []);
});

test('computeReactionOverlayPosition positions above bubble and clamps inside safe viewport bounds', () => {
  // Normal mid-screen bubble aligns cleanly above the bubble
  const mid = computeReactionOverlayPosition({
    bubbleRect: { top: 420, bottom: 480, left: 40, right: 240 },
    boundsRect: { top: 0, bottom: 900, left: 0, right: 390 },
    safeTopOffsetPx: 72,
    overlayWidth: 280,
    overlayHeight: 96,
    align: 'left',
  });
  assert.equal(mid.top, 420 - 8 - 96);
  assert.equal(mid.left, 40);

  // Near-top bubble behind fixed header + banner flips below bubble when bottom space fits
  const nearTopFlip = computeReactionOverlayPosition({
    bubbleRect: { top: 150, bottom: 190, left: 100, right: 382 },
    boundsRect: { top: 0, bottom: 844, left: 0, right: 390 },
    safeTopOffsetPx: 140,
    overlayWidth: 300,
    overlayHeight: 110,
    align: 'right',
    edgePadding: 8,
    bubbleGap: 8,
  });
  assert.equal(nearTopFlip.top, 198);
  assert.ok(nearTopFlip.left >= 8);
  assert.ok(nearTopFlip.left + 300 <= 382);

  // Oversized bubble without space above or below still clamps cleanly below safeTopOffsetPx
  const constrained = computeReactionOverlayPosition({
    bubbleRect: { top: 150, bottom: 820, left: 12, right: 380 },
    boundsRect: { top: 0, bottom: 844, left: 0, right: 390 },
    safeTopOffsetPx: 140,
    overlayWidth: 300,
    overlayHeight: 220,
    align: 'left',
    edgePadding: 8,
    bubbleGap: 8,
  });
  assert.equal(constrained.top, 148);
});
