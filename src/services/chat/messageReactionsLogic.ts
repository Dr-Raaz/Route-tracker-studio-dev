export interface MessageReactionSummary {
  emoji: string;
  count: number;
  reactedByMe: boolean;
}

export const QUICK_REACTION_EMOJIS = ['❤️', '😂', '😮', '😢', '👍', '👎'] as const;
export const MAX_REACTIONS_PER_USER_PER_MESSAGE = 3;

export interface EmojiCatalogEntry {
  emoji: string;
  label: string;
  keywords: readonly string[];
  category: 'Smileys' | 'Gestures' | 'Hearts' | 'Celebration' | 'Travel & Places' | 'Objects';
}

export const FULL_EMOJI_CATALOG: readonly EmojiCatalogEntry[] = [
  // Quick defaults + Smileys
  { emoji: '❤️', label: 'Red heart', keywords: ['love', 'heart', 'like'], category: 'Hearts' },
  { emoji: '😂', label: 'Tears of joy', keywords: ['laugh', 'haha', 'lol', 'funny'], category: 'Smileys' },
  { emoji: '😮', label: 'Surprised', keywords: ['wow', 'omg', 'shock', 'surprised'], category: 'Smileys' },
  { emoji: '😢', label: 'Crying', keywords: ['sad', 'cry', 'tear'], category: 'Smileys' },
  { emoji: '👍', label: 'Thumbs up', keywords: ['yes', 'ok', 'good', 'like', 'agree'], category: 'Gestures' },
  { emoji: '👎', label: 'Thumbs down', keywords: ['no', 'dislike', 'bad'], category: 'Gestures' },

  // Expressive Smileys
  { emoji: '😍', label: 'Heart eyes', keywords: ['love', 'adore', 'crush'], category: 'Smileys' },
  { emoji: '🥰', label: 'Smiling with hearts', keywords: ['warm', 'love', 'affection'], category: 'Smileys' },
  { emoji: '🤣', label: 'Rolling laughing', keywords: ['rofl', 'lmao', 'hilarious'], category: 'Smileys' },
  { emoji: '😊', label: 'Smiling', keywords: ['happy', 'smile', 'warm'], category: 'Smileys' },
  { emoji: '😅', label: 'Sweat smile', keywords: ['phew', 'nervous', 'relief'], category: 'Smileys' },
  { emoji: '🥹', label: 'Holding back tears', keywords: ['touched', 'aww', 'grateful'], category: 'Smileys' },
  { emoji: '😎', label: 'Cool sunglasses', keywords: ['cool', 'awesome', 'chill'], category: 'Smileys' },
  { emoji: '🤩', label: 'Star struck', keywords: ['excited', 'amazing', 'star'], category: 'Smileys' },
  { emoji: '🥳', label: 'Partying face', keywords: ['party', 'celebrate', 'birthday'], category: 'Smileys' },
  { emoji: '🤔', label: 'Thinking', keywords: ['hmm', 'think', 'wonder', 'question'], category: 'Smileys' },
  { emoji: '🤯', label: 'Mind blown', keywords: ['mindblown', 'crazy', 'shocked'], category: 'Smileys' },
  { emoji: '😭', label: 'Loudly crying', keywords: ['sob', 'sad', 'tears'], category: 'Smileys' },
  { emoji: '😡', label: 'Angry', keywords: ['mad', 'angry', 'upset'], category: 'Smileys' },
  { emoji: '😴', label: 'Sleeping', keywords: ['sleep', 'tired', 'zzz'], category: 'Smileys' },
  { emoji: '😇', label: 'Angel halo', keywords: ['innocent', 'sweet', 'angel'], category: 'Smileys' },
  { emoji: '🤗', label: 'Hugging', keywords: ['hug', 'care', 'support'], category: 'Smileys' },
  { emoji: '🫡', label: 'Salute', keywords: ['respect', 'roger', 'aye'], category: 'Smileys' },
  { emoji: '👀', label: 'Eyes looking', keywords: ['look', 'watch', 'see'], category: 'Smileys' },
  { emoji: '🙈', label: 'See no evil', keywords: ['oops', 'shy', 'monkey'], category: 'Smileys' },

  // Gestures
  { emoji: '👏', label: 'Clapping hands', keywords: ['clap', 'bravo', 'applause'], category: 'Gestures' },
  { emoji: '🙏', label: 'Folded hands', keywords: ['please', 'thanks', 'thank you', 'hope'], category: 'Gestures' },
  { emoji: '🙌', label: 'Raising hands', keywords: ['hooray', 'yay', 'win'], category: 'Gestures' },
  { emoji: '🤝', label: 'Handshake', keywords: ['deal', 'agree', 'partner'], category: 'Gestures' },
  { emoji: '💪', label: 'Flexed bicep', keywords: ['strong', 'gym', 'power'], category: 'Gestures' },
  { emoji: '🫶', label: 'Heart hands', keywords: ['care', 'love', 'support'], category: 'Gestures' },
  { emoji: '✌️', label: 'Peace victory', keywords: ['peace', 'bye', 'two'], category: 'Gestures' },
  { emoji: '🤞', label: 'Crossed fingers', keywords: ['luck', 'hope', 'wish'], category: 'Gestures' },
  { emoji: '👌', label: 'OK hand', keywords: ['ok', 'perfect', 'nice'], category: 'Gestures' },
  { emoji: '👋', label: 'Waving hand', keywords: ['hi', 'hello', 'bye', 'wave'], category: 'Gestures' },

  // Hearts & Celebration
  { emoji: '🧡', label: 'Orange heart', keywords: ['heart', 'warm'], category: 'Hearts' },
  { emoji: '💛', label: 'Yellow heart', keywords: ['heart', 'gold', 'friend'], category: 'Hearts' },
  { emoji: '💚', label: 'Green heart', keywords: ['heart', 'green', 'go'], category: 'Hearts' },
  { emoji: '💙', label: 'Blue heart', keywords: ['heart', 'blue', 'trust'], category: 'Hearts' },
  { emoji: '💜', label: 'Purple heart', keywords: ['heart', 'purple'], category: 'Hearts' },
  { emoji: '🤍', label: 'White heart', keywords: ['heart', 'pure', 'white'], category: 'Hearts' },
  { emoji: '💔', label: 'Broken heart', keywords: ['heartbreak', 'sad'], category: 'Hearts' },
  { emoji: '🔥', label: 'Fire', keywords: ['hot', 'lit', 'fire', 'awesome'], category: 'Celebration' },
  { emoji: '🎉', label: 'Party popper', keywords: ['congrats', 'celebrate', 'party'], category: 'Celebration' },
  { emoji: '✨', label: 'Sparkles', keywords: ['shine', 'magic', 'clean'], category: 'Celebration' },
  { emoji: '💯', label: '100 percent', keywords: ['agree', 'perfect', 'hundred'], category: 'Celebration' },
  { emoji: '🏆', label: 'Trophy', keywords: ['win', 'champion', 'goal'], category: 'Celebration' },
  { emoji: '⭐', label: 'Star', keywords: ['star', 'favorite', 'great'], category: 'Celebration' },
  { emoji: '🎈', label: 'Balloon', keywords: ['party', 'birthday', 'fun'], category: 'Celebration' },

  // Travel, GPS & Objects
  { emoji: '📍', label: 'Round pushpin', keywords: ['pin', 'location', 'here', 'map'], category: 'Travel & Places' },
  { emoji: '🗺️', label: 'World map', keywords: ['map', 'route', 'directions'], category: 'Travel & Places' },
  { emoji: '🧭', label: 'Compass', keywords: ['navigate', 'north', 'explore'], category: 'Travel & Places' },
  { emoji: '🚗', label: 'Car', keywords: ['drive', 'car', 'road', 'eta'], category: 'Travel & Places' },
  { emoji: '🚶', label: 'Walking', keywords: ['walk', 'foot', 'omw'], category: 'Travel & Places' },
  { emoji: '🏃', label: 'Running', keywords: ['run', 'hurry', 'jog'], category: 'Travel & Places' },
  { emoji: '🚴', label: 'Cycling', keywords: ['bike', 'cycle', 'ride'], category: 'Travel & Places' },
  { emoji: '⛰️', label: 'Mountain', keywords: ['hike', 'trail', 'mountain'], category: 'Travel & Places' },
  { emoji: '☀️', label: 'Sun', keywords: ['sunny', 'weather', 'morning'], category: 'Travel & Places' },
  { emoji: '🌧️', label: 'Rain cloud', keywords: ['rain', 'weather', 'storm'], category: 'Travel & Places' },
  { emoji: '⚡', label: 'Lightning', keywords: ['fast', 'energy', 'bolt'], category: 'Objects' },
  { emoji: '✅', label: 'Check mark', keywords: ['done', 'yes', 'confirm', 'check'], category: 'Objects' },
  { emoji: '🚀', label: 'Rocket', keywords: ['launch', 'fast', 'go'], category: 'Objects' },
  { emoji: '☕', label: 'Coffee', keywords: ['coffee', 'tea', 'break'], category: 'Objects' },
  { emoji: '🍕', label: 'Pizza', keywords: ['food', 'dinner', 'lunch'], category: 'Objects' },
  { emoji: '🎵', label: 'Musical note', keywords: ['music', 'song', 'audio'], category: 'Objects' },
  { emoji: '📷', label: 'Camera', keywords: ['photo', 'picture', 'snap'], category: 'Objects' },
  { emoji: '🔒', label: 'Locked padlock', keywords: ['safe', 'private', 'lock'], category: 'Objects' },
  { emoji: '🎯', label: 'Target bullseye', keywords: ['goal', 'exact', 'spot'], category: 'Objects' },
  { emoji: '🕒', label: 'Clock', keywords: ['time', 'late', 'wait', 'soon'], category: 'Objects' },
];

export function sanitizeReactionEmoji(rawEmoji: unknown): string | null {
  if (typeof rawEmoji !== 'string') return null;
  const trimmed = rawEmoji.trim();
  if (!trimmed || trimmed.length > 32 || /[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function normalizeMessageReactions(raw: unknown): MessageReactionSummary[] {
  if (!Array.isArray(raw)) return [];
  const merged: MessageReactionSummary[] = [];
  const indexByEmoji = new Map<string, number>();

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const emoji = sanitizeReactionEmoji(record.emoji);
    if (!emoji) continue;

    const numericCount = Number(record.count);
    const count = Number.isFinite(numericCount) && numericCount > 0 ? Math.floor(numericCount) : 0;
    if (count <= 0) continue;

    const reactedByMe = Boolean(
      record.reactedByMe !== undefined ? record.reactedByMe : record.reacted_by_me
    );

    const existingIndex = indexByEmoji.get(emoji);
    if (existingIndex === undefined) {
      indexByEmoji.set(emoji, merged.length);
      merged.push({ emoji, count, reactedByMe });
    } else {
      const existing = merged[existingIndex];
      merged[existingIndex] = {
        emoji,
        count: existing.count + count,
        reactedByMe: existing.reactedByMe || reactedByMe,
      };
    }
  }

  return merged;
}

export function countMyReactions(reactions: readonly MessageReactionSummary[] | undefined): number {
  if (!reactions || reactions.length === 0) return 0;
  let total = 0;
  for (const item of reactions) {
    if (item.reactedByMe) total += 1;
  }
  return total;
}

export function canToggleReaction(
  reactions: readonly MessageReactionSummary[] | undefined,
  rawEmoji: string
): boolean {
  const emoji = sanitizeReactionEmoji(rawEmoji);
  if (!emoji) return false;
  const list = reactions ?? [];
  const existing = list.find((item) => item.emoji === emoji);
  if (existing?.reactedByMe) {
    return true;
  }
  return countMyReactions(list) < MAX_REACTIONS_PER_USER_PER_MESSAGE;
}

export interface OptimisticReactionToggleResult {
  reactions: MessageReactionSummary[];
  changed: boolean;
  action: 'added' | 'removed' | 'limit_reached' | 'invalid';
}

export function applyOptimisticReactionToggle(
  currentReactions: readonly MessageReactionSummary[] | undefined,
  rawEmoji: string
): OptimisticReactionToggleResult {
  const list = currentReactions ? [...currentReactions] : [];
  const emoji = sanitizeReactionEmoji(rawEmoji);
  if (!emoji) {
    return { reactions: list, changed: false, action: 'invalid' };
  }

  const index = list.findIndex((item) => item.emoji === emoji);
  if (index >= 0 && list[index].reactedByMe) {
    const existing = list[index];
    if (existing.count <= 1) {
      list.splice(index, 1);
    } else {
      list[index] = {
        emoji: existing.emoji,
        count: existing.count - 1,
        reactedByMe: false,
      };
    }
    return { reactions: list, changed: true, action: 'removed' };
  }

  if (countMyReactions(list) >= MAX_REACTIONS_PER_USER_PER_MESSAGE) {
    return { reactions: list, changed: false, action: 'limit_reached' };
  }

  if (index >= 0) {
    const existing = list[index];
    list[index] = {
      emoji: existing.emoji,
      count: existing.count + 1,
      reactedByMe: true,
    };
  } else {
    list.push({
      emoji,
      count: 1,
      reactedByMe: true,
    });
  }

  return { reactions: list, changed: true, action: 'added' };
}

export function searchEmojiCatalog(query: string): readonly EmojiCatalogEntry[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return FULL_EMOJI_CATALOG;
  return FULL_EMOJI_CATALOG.filter((entry) => {
    if (entry.emoji.includes(normalized)) return true;
    if (entry.label.toLowerCase().includes(normalized)) return true;
    if (entry.category.toLowerCase().includes(normalized)) return true;
    return entry.keywords.some((kw) => kw.toLowerCase().includes(normalized));
  });
}

export interface OverlayClampingInput {
  bubbleRect: { top: number; bottom: number; left: number; right: number };
  boundsRect: { top: number; bottom: number; left: number; right: number };
  safeTopOffsetPx?: number;
  overlayWidth: number;
  overlayHeight: number;
  align: 'left' | 'right';
  edgePadding?: number;
  bubbleGap?: number;
}

export interface OverlayClampingOutput {
  left: number;
  top: number;
  maxPickerHeight: number;
}

/**
 * Computes fixed viewport coordinates (top/left) for the stacked reaction + action
 * overlay so it sits directly above the message bubble whenever space permits, and
 * clamps tightly inside `boundsRect` below any fixed header/banner without clipping
 * horizontally or vertically.
 */
export function computeReactionOverlayPosition(
  input: OverlayClampingInput
): OverlayClampingOutput {
  const edgePadding = input.edgePadding ?? 8;
  const bubbleGap = input.bubbleGap ?? 8;
  const minTop = input.boundsRect.top + (input.safeTopOffsetPx ?? 0) + edgePadding;
  const maxBottom = Math.max(minTop + 80, input.boundsRect.bottom - edgePadding);
  const availableHeight = Math.max(80, maxBottom - minTop);
  const effectiveHeight = Math.min(input.overlayHeight, availableHeight);

  const preferredTopAbove = input.bubbleRect.top - bubbleGap - effectiveHeight;
  const preferredTopBelow = input.bubbleRect.bottom + bubbleGap;
  let clampedTop: number;
  if (preferredTopAbove >= minTop) {
    clampedTop = preferredTopAbove;
  } else if (preferredTopBelow + effectiveHeight <= maxBottom) {
    clampedTop = preferredTopBelow;
  } else {
    clampedTop = Math.max(
      minTop,
      Math.min(preferredTopAbove, maxBottom - effectiveHeight)
    );
  }

  const minLeft = input.boundsRect.left + edgePadding;
  const maxLeft = Math.max(
    minLeft,
    input.boundsRect.right - edgePadding - input.overlayWidth
  );
  const preferredLeft =
    input.align === 'right'
      ? input.bubbleRect.right - input.overlayWidth
      : input.bubbleRect.left;
  const clampedLeft = Math.max(minLeft, Math.min(preferredLeft, maxLeft));

  return {
    left: Math.round(clampedLeft),
    top: Math.round(clampedTop),
    maxPickerHeight: Math.max(140, Math.round(availableHeight - 96)),
  };
}
