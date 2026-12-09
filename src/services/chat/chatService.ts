import type { SupabaseClient } from '@supabase/supabase-js';
import type { AuthState } from '../auth/authState';
import type { Database } from '../supabase/database.types';
import { parseWaveformArray } from './voiceAudioLogic';
import {
  normalizeMessageReactions,
  type MessageReactionSummary,
} from './messageReactionsLogic';

export type { MessageReactionSummary } from './messageReactionsLogic';

export const MESSAGE_MAX_LENGTH = 2000;
export const DEFAULT_MESSAGE_PAGE_SIZE = 50;

export interface ConversationListItem {
  conversationId: string;
  peerUserId: string;
  peerUsername: string;
  peerDisplayName: string | null;
  isFriend: boolean;
  lastMessageId: string | null;
  lastMessageSenderId: string | null;
  lastMessageBody: string | null;
  lastMessageCreatedAt: string | null;
  lastReadAt: string | null;
  unreadCount: number;
  createdAt: string;
  mutedUntil?: string | null;
  lastMessageType?: 'text' | 'voice' | 'video' | 'image' | 'file' | null;
}

export interface ConversationSummary {
  conversationId: string;
  peerUserId: string;
  peerUsername: string;
  peerDisplayName: string | null;
  isFriend: boolean;
  createdAt: string;
  lastMessageAt: string | null;
}

export type LocalMediaUploadStatus = 'uploading' | 'sending' | 'failed';

export interface ChatMessage {
  id: string;
  conversationId: string;
  senderId: string;
  body: string;
  createdAt: string;
  replyToMessageId?: string | null;
  replyBody?: string | null;
  replySenderId?: string | null;
  deliveryState?: 'sent' | 'delivered' | 'read' | null;
  messageType?: 'text' | 'voice' | 'video' | 'image' | 'file';
  mediaPath?: string | null;
  mediaMimeType?: string | null;
  mediaDurationMs?: number | null;
  mediaSizeBytes?: number | null;
  mediaWaveform?: number[] | null;
  fileName?: string | null;
  fileSizeBytes?: number | null;
  downloadedAt?: string | null;
  cloudDeletedAt?: string | null;
  cloudExpiresAt?: string | null;
  reactions?: MessageReactionSummary[];
  localUploadStatus?: LocalMediaUploadStatus;
  localUploadProgress?: number;
  localUploadError?: string | null;
  localPreviewUrl?: string | null;
}

export function isOptimisticLocalMessage(
  message: Pick<ChatMessage, 'id' | 'localUploadStatus'>
): boolean {
  return (
    Boolean(message.localUploadStatus) ||
    message.id.startsWith('local-media-') ||
    message.id.startsWith('pending-')
  );
}

export interface MessagePageCursor {
  beforeCreatedAt: string;
  beforeId: string;
}

export interface MessagePageResult {
  messages: ChatMessage[];
  hasMore: boolean;
  nextCursor: MessagePageCursor | null;
}

export class UserFacingChatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingChatError';
  }
}

export function canUseChat(auth: AuthState): boolean {
  return auth.phase === 'authenticated' && Boolean(auth.userId) && Boolean(auth.profile);
}

export function validateMessageBody(rawBody: string): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const normalized = rawBody.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  if (normalized.length === 0) {
    return { valid: false, normalized: '', error: 'Enter a message before sending.' };
  }
  if (normalized.length > MESSAGE_MAX_LENGTH) {
    return {
      valid: false,
      normalized,
      error: `Messages must be ${MESSAGE_MAX_LENGTH} characters or fewer.`,
    };
  }
  return { valid: true, normalized };
}

function safeCodeToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'unspecified_code' || trimmed === 'unspecified_error') return undefined;
  return /^[a-z0-9_-]{1,64}$/i.test(trimmed) ? trimmed : undefined;
}

function safeErrorMetadata(error: unknown): { code?: string; status?: number } {
  if (!error || typeof error !== 'object') return {};

  const record = error as Record<string, unknown>;
  let code = safeCodeToken(record.code);
  if (!code && record.details && typeof record.details === 'object') {
    const details = record.details as Record<string, unknown>;
    code = safeCodeToken(details.code) ?? safeCodeToken(details.error);
  }
  const status = typeof record.status === 'number' ? record.status : undefined;
  return { code, status };
}

function withStatus(error: unknown, status?: number): unknown {
  if (!error || typeof error !== 'object' || typeof status !== 'number') return error;
  const record = error as Record<string, unknown>;
  if (typeof record.status === 'number') return error;
  return Object.assign(new Error('Chat RPC error'), {
    code: record.code,
    details: record.details,
    status,
  });
}

export function toUserFacingChatError(error: unknown): string {
  if (error instanceof UserFacingChatError) return error.message;

  const { code, status } = safeErrorMetadata(error);
  const normalizedCode = code?.toUpperCase() ?? '';

  if (normalizedCode === '23514') {
    return `Message must be between 1 and ${MESSAGE_MAX_LENGTH} characters.`;
  }
  if (normalizedCode === '22023') {
    return 'That chat action could not be completed with the selected conversation.';
  }
  if (normalizedCode === 'P0002') {
    return 'That conversation or user could not be found.';
  }
  if (normalizedCode === '42501' || status === 403) {
    return 'This action is only allowed between active friends with verified accounts.';
  }
  if (
    status === 401 ||
    ['SESSION_EXPIRED', 'REFRESH_TOKEN_NOT_FOUND', 'REFRESH_TOKEN_ALREADY_USED', 'BAD_JWT', 'PGRST301'].includes(
      normalizedCode
    )
  ) {
    return 'Your session has expired. Sign in again to continue.';
  }
  if (['PGRST202', 'PGRST205', '42883', '42P01', '3F000'].includes(normalizedCode) || status === 404) {
    return 'Chat service setup is incomplete on the server. Apply the chat database migration and try again.';
  }

  const message = error instanceof Error ? error.message : '';
  if (error instanceof TypeError || /fetch|load failed|network|connection/i.test(message)) {
    return 'Could not reach the chat service. Check your connection and try again.';
  }

  return 'The chat request could not be completed. Please try again.';
}

function compareMessagesAsc(a: ChatMessage, b: ChatMessage): number {
  const timeA = Date.parse(a.createdAt);
  const timeB = Date.parse(b.createdAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? -1 : 1;
  }
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export function mergeMessagesChronologically(
  existing: readonly ChatMessage[],
  incoming: readonly ChatMessage[]
): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const item of existing) {
    byId.set(item.id, item);
  }
  for (const item of incoming) {
    byId.set(item.id, item);
  }
  return Array.from(byId.values()).sort(compareMessagesAsc);
}

export function getNextMessageCursor(messages: readonly ChatMessage[]): MessagePageCursor | null {
  if (messages.length === 0) return null;
  const sorted = [...messages].sort(compareMessagesAsc);
  const oldest = sorted[0];
  return {
    beforeCreatedAt: oldest.createdAt,
    beforeId: oldest.id,
  };
}

export async function listConversations(
  client: SupabaseClient<Database>
): Promise<ConversationListItem[]> {
  const { data, error, status } = await client.rpc('list_conversations_v2');
  if (error) {
    throw withStatus(error, status);
  }

  return (data ?? []).map((row) => ({
    conversationId: row.conversation_id,
    peerUserId: row.peer_user_id,
    peerUsername: row.peer_username,
    peerDisplayName: row.peer_display_name ?? null,
    isFriend: Boolean(row.is_friend),
    lastMessageId: row.last_message_id ?? null,
    lastMessageSenderId: row.last_message_sender_id ?? null,
    lastMessageBody: row.last_message_body ?? null,
    lastMessageCreatedAt: row.last_message_created_at ?? null,
    lastReadAt: row.last_read_at ?? null,
    unreadCount: Number(row.unread_count ?? 0),
    createdAt: row.created_at,
    mutedUntil: row.muted_until ?? null,
    lastMessageType:
      row.last_message_type === 'voice'
        ? 'voice'
        : row.last_message_type === 'video'
          ? 'video'
          : row.last_message_type === 'image'
            ? 'image'
            : row.last_message_type === 'file'
              ? 'file'
              : row.last_message_id
                ? 'text'
                : null,
  }));
}

export async function getOrCreateConversation(
  client: SupabaseClient<Database>,
  targetUserId: string
): Promise<ConversationSummary> {
  if (!targetUserId.trim()) {
    throw new UserFacingChatError('Select a valid friend before opening a conversation.');
  }

  const { data, error, status } = await client.rpc('get_or_create_conversation', {
    target_user_id: targetUserId,
  });
  if (error) {
    if (safeErrorMetadata(error).code?.toUpperCase() === '42501') {
      throw new UserFacingChatError('You can only start a new conversation with an active friend.');
    }
    throw withStatus(error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingChatError('Could not open this conversation. Refresh and try again.');
  }

  return {
    conversationId: row.conversation_id,
    peerUserId: row.peer_user_id,
    peerUsername: row.peer_username,
    peerDisplayName: row.peer_display_name ?? null,
    isFriend: Boolean(row.is_friend),
    createdAt: row.created_at,
    lastMessageAt: row.last_message_at ?? null,
  };
}

export async function listMessages(
  client: SupabaseClient<Database>,
  conversationId: string,
  cursor: MessagePageCursor | null = null,
  pageSize = DEFAULT_MESSAGE_PAGE_SIZE
): Promise<MessagePageResult> {
  if (!conversationId.trim()) {
    throw new UserFacingChatError('Select a conversation first.');
  }

  const safeLimit = Math.max(1, Math.min(100, Math.floor(pageSize)));
  const requestLimit = Math.min(100, safeLimit + 1);

  const { data, error, status } = await client.rpc('list_messages_v2', {
    p_conversation_id: conversationId,
    p_before_created_at: cursor ? cursor.beforeCreatedAt : null,
    p_before_id: cursor ? cursor.beforeId : null,
    p_limit: requestLimit,
  });
  if (error) {
    throw withStatus(error, status);
  }

  const rows: ChatMessage[] = (data ?? []).map((row): ChatMessage => ({
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    body: row.body,
    createdAt: row.created_at,
    replyToMessageId: row.reply_to_message_id ?? null,
    replyBody: row.reply_body ?? null,
    replySenderId: row.reply_sender_id ?? null,
    deliveryState: row.delivery_state ?? null,
    messageType:
      row.message_type === 'voice'
        ? 'voice'
        : row.message_type === 'video'
          ? 'video'
          : row.message_type === 'image'
            ? 'image'
            : row.message_type === 'file'
              ? 'file'
              : 'text',
    mediaPath: row.media_path ?? null,
    mediaMimeType: row.media_mime_type ?? null,
    mediaDurationMs: typeof row.media_duration_ms === 'number' ? row.media_duration_ms : null,
    mediaSizeBytes: typeof row.media_size_bytes === 'number' ? row.media_size_bytes : null,
    mediaWaveform: parseWaveformArray(row.media_waveform),
    fileName: row.file_name ?? null,
    fileSizeBytes: typeof row.file_size_bytes === 'number' ? row.file_size_bytes : null,
    downloadedAt: row.downloaded_at ?? null,
    cloudDeletedAt: row.cloud_deleted_at ?? null,
    cloudExpiresAt: row.cloud_expires_at ?? null,
    reactions: normalizeMessageReactions(row.reactions),
  }));

  const hasMore = rows.length > safeLimit;
  const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
  const messages = mergeMessagesChronologically([], pageRows);

  return {
    messages,
    hasMore,
    nextCursor: hasMore ? getNextMessageCursor(messages) : null,
  };
}

export async function markMessageDelivered(
  client: SupabaseClient<Database>,
  conversationId: string,
  messageId: string
): Promise<void> {
  const { error, status } = await client.rpc('mark_conversation_delivered', {
    p_conversation_id: conversationId,
    p_message_id: messageId,
  });
  if (error) throw withStatus(error, status);
}

export async function sendMessage(
  client: SupabaseClient<Database>,
  conversationId: string,
  rawBody: string,
  replyToMessageId: string | null = null
): Promise<ChatMessage> {
  if (!conversationId.trim()) {
    throw new UserFacingChatError('Select a conversation first.');
  }

  const validation = validateMessageBody(rawBody);
  if (!validation.valid) {
    throw new UserFacingChatError(validation.error ?? 'Enter a valid message.');
  }

  const { data, error, status } = await client.rpc('send_message_v2', {
    p_conversation_id: conversationId,
    p_body: validation.normalized,
    p_reply_to_message_id: replyToMessageId,
  });
  if (error) {
    if (safeErrorMetadata(error).code?.toUpperCase() === '42501') {
      throw new UserFacingChatError('Messages can only be sent to active friends.');
    }
    throw withStatus(error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  if (!row) {
    throw new UserFacingChatError('The sent message confirmation was incomplete. Refresh and try again.');
  }

  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    body: row.body,
    createdAt: row.created_at,
    replyToMessageId: row.reply_to_message_id ?? null,
    replyBody: row.reply_body ?? null,
    replySenderId: row.reply_sender_id ?? null,
    deliveryState: 'sent',
    messageType: 'text',
  };
}

export async function deleteChatMessage(client: SupabaseClient<Database>, messageId: string, forBoth: boolean): Promise<void> {
  const { error, status } = await client.rpc('chat_delete_message', { p_message_id: messageId, p_for_both: forBoth });
  if (error) throw withStatus(error, status);
}

export async function deleteChatConversation(client: SupabaseClient<Database>, conversationId: string, forBoth: boolean): Promise<void> {
  const { error, status } = await client.rpc('chat_delete_conversation', { p_conversation_id: conversationId, p_for_both: forBoth });
  if (error) throw withStatus(error, status);
}

export async function setChatMute(client: SupabaseClient<Database>, conversationId: string, mutedUntil: string | null): Promise<void> {
  const { error, status } = await client.rpc('chat_set_mute', { p_conversation_id: conversationId, p_muted_until: mutedUntil });
  if (error) throw withStatus(error, status);
}

export async function markConversationRead(
  client: SupabaseClient<Database>,
  conversationId: string
): Promise<string> {
  if (!conversationId.trim()) {
    throw new UserFacingChatError('Select a conversation first.');
  }

  const { data, error, status } = await client.rpc('mark_conversation_read', {
    p_conversation_id: conversationId,
  });
  if (error) {
    throw withStatus(error, status);
  }

  return typeof data === 'string' ? data : new Date().toISOString();
}

export interface ToggleMessageReactionResult {
  limitReached: boolean;
  action?: 'added' | 'removed';
  reactions: MessageReactionSummary[] | null;
}

export async function toggleMessageReaction(
  client: SupabaseClient<Database>,
  messageId: string,
  emoji: string
): Promise<ToggleMessageReactionResult> {
  const { data, error, status } = await client.rpc('toggle_message_reaction', {
    p_message_id: messageId,
    p_emoji: emoji,
  });

  if (error) {
    const code = safeErrorMetadata(error).code?.toUpperCase() ?? '';
    if (code === '23514') {
      return { limitReached: true, reactions: null };
    }
    throw withStatus(error, status);
  }

  const row = Array.isArray(data) ? data[0] : null;
  return {
    limitReached: false,
    action: row?.action === 'removed' ? 'removed' : 'added',
    reactions: row ? normalizeMessageReactions(row.reactions) : null,
  };
}

export async function getMessageReactions(
  client: SupabaseClient<Database>,
  messageId: string
): Promise<MessageReactionSummary[]> {
  const { data, error, status } = await client.rpc('get_message_reactions', {
    p_message_id: messageId,
  });
  if (error) {
    throw withStatus(error, status);
  }
  return normalizeMessageReactions(data);
}

