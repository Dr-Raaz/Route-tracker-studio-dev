import React, { Suspense, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  ArrowUp,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  MoreVertical,
  Reply,
  Trash2,
  UserMinus,
  Clock,
  Loader2,
  MapPin,
  MessageCircle,
  Mic,
  Send,
  Video,
  X,
} from 'lucide-react';
import {
  isOptimisticLocalMessage,
  MESSAGE_MAX_LENGTH,
  type ChatMessage,
  type ConversationListItem,
} from '../../services/chat/chatService';
import type { LocationShareSession } from '../../services/locationSharing/locationSharingService';
import type { ThemeMode } from '../../types/settings';
import type { SharedLocationState } from '../../hooks/useSharedLocation';
import { INITIAL_SHARED_LOCATION_DIAGNOSTICS } from '../../hooks/sharedLocationLogic';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { formatDateShort } from '../../utils/format';
import {
  resolveConversationEarthButtonMode,
  type FamilyPeerRelationship,
} from '../../services/family/familyLogic';
import {
  formatVoiceDuration,
  getComposerActionMode,
  VoicePlaybackCoordinator,
  type CapturedVoiceRecording,
} from '../../services/chat/voiceAudioLogic';
import {
  formatVideoDuration,
  toggleComposerMediaMode,
  VIDEO_HOLD_START_DELAY_MS,
  VIDEO_TAP_MAX_MOVE_PX,
  type CapturedVideoRecording,
  type ComposerMediaMode,
} from '../../services/chat/videoMediaLogic';
import {
  ATTACHMENT_MAX_FILES_PER_BATCH,
  type AttachmentCandidate,
} from '../../services/chat/attachmentLogic';
import type {
  LocalAttachmentRecord,
  SaveToDeviceResult,
} from '../../services/chat/attachmentLocalStore';
import {
  buildCandidatesFromFileList,
  captureNativeCameraAttachment,
  deleteNativeTempAttachments,
  isAndroidNativePlatform,
  pickNativeDocumentAttachments,
  pickNativeGalleryAttachments,
} from '../../services/chat/attachmentPicker';
import { getConversationLocationShareViewState } from './chatViewModel';
import { useAndroidBackHandler } from '../../utils/androidBackNavigation';
import {
  useVoiceComposerController,
  VoiceComposerBar,
  type VoiceSendResult,
} from './VoiceComposerBar';
import {
  useVideoComposerController,
  VideoComposerBar,
  type VideoSendResult,
} from './VideoComposerBar';
import { VoiceMessageBubble } from './VoiceMessageBubble';
import { VideoMessageBubble } from './VideoMessageBubble';
import { AttachmentPickerSheet } from './AttachmentPickerSheet';
import { AttachmentPreviewModal } from './AttachmentPreviewModal';
import { AttachmentMessageBubble } from './AttachmentMessageBubble';
import { MessageReactionCounters } from './MessageReactionCounters';
import { MessageReactionOverlay } from './MessageReactionOverlay';

const SharedLocationMap = React.lazy(() =>
  import('./SharedLocationMap').then((mod) => ({ default: mod.SharedLocationMap }))
);

export interface ConversationScreenProps {
  conversation?: ConversationListItem | null;
  familyRelationship?: FamilyPeerRelationship | null;
  peerPresence?: { lastSeenAt: string; isOnline: boolean } | null;
  isOpeningConversation?: boolean;
  currentUserId?: string | null;
  theme?: ThemeMode;
  sharedLocation?: SharedLocationState;
  messages?: readonly ChatMessage[];
  isLoadingMessages?: boolean;
  isLoadingOlder?: boolean;
  hasMoreMessages?: boolean;
  isSending?: boolean;
  error?: string | null;
  locationShareSession?: LocationShareSession | null;
  isSubmittingLocationShare?: boolean;
  locationShareError?: string | null;
  onLoadOlder?: () => Promise<void>;
  onSendMessage?: (body: string, replyToMessageId?: string | null) => Promise<boolean>;
  onSendVoiceMessage?: (
    recording: CapturedVoiceRecording,
    options?: {
      mediaPath?: string | null;
      replyToMessageId?: string | null;
      onProgress?: (percent: number) => void;
    }
  ) => Promise<VoiceSendResult>;
  onResolveVoiceUrl?: (mediaPath: string, forceRefresh?: boolean) => Promise<string>;
  onSendVideoMessage?: (
    recording: CapturedVideoRecording,
    options?: {
      mediaPath?: string | null;
      replyToMessageId?: string | null;
      onProgress?: (percent: number) => void;
    }
  ) => Promise<VideoSendResult>;
  onResolveVideoUrl?: (mediaPath: string, forceRefresh?: boolean) => Promise<string>;
  onSendAttachmentMessages?: (
    attachments: readonly AttachmentCandidate[],
    options?: { replyToMessageId?: string | null }
  ) => Promise<{ ok: boolean; localIds: string[]; error?: string }>;
  onResolveAttachmentUrl?: (mediaPath: string, forceRefresh?: boolean) => Promise<string>;
  onOpenAttachmentLocalCopy?: (
    message: ChatMessage
  ) => Promise<{ record: LocalAttachmentRecord; objectUrl: string }>;
  onSaveAttachmentToDevice?: (message: ChatMessage) => Promise<SaveToDeviceResult>;
  onRetryMediaMessage?: (messageId: string) => Promise<void> | void;
  onDiscardFailedMediaMessage?: (messageId: string) => void;
  onToggleReaction?: (messageId: string, emoji: string) => Promise<void> | void;
  onDeleteMessage?: (messageId: string, forBoth: boolean) => Promise<boolean>;
  onDeleteConversation?: (forBoth: boolean) => Promise<boolean>;
  onSetConversationMute?: (mutedUntil: string | null) => Promise<boolean>;
  onRemoveFriend?: (friendUserId: string, username: string) => Promise<boolean>;
  onRequestLocationShare?: () => Promise<unknown>;
  onAcceptLocationShare?: (sessionId: string) => Promise<unknown>;
  onDeclineLocationShare?: (sessionId: string) => Promise<unknown>;
  onEndLocationShare?: (sessionId: string) => Promise<unknown>;
  onOpenFamilyMap?: (peerUserId: string) => void;
  onClearError?: () => void;
  onClearLocationShareError?: () => void;
  onSharedMapOpenChange?: (open: boolean) => void;
  showActiveLocationCardInPopup?: boolean;
  onBack?: () => void;
  onPopupClose?: () => void;
}

function formatLastSeen(isoTimestamp: string): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return '';
  const target = new Date(parsed);
  const now = new Date();
  const sameDay = now.getFullYear() === target.getFullYear()
    && now.getMonth() === target.getMonth()
    && now.getDate() === target.getDate();
  const value = sameDay
    ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(target)
    : formatDateShort(parsed);
  return `Last seen ${value}`;
}

function formatMessageTime(isoTimestamp: string): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return '';
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(parsed));
}

function formatMessageTimestampLabel(isoTimestamp: string): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return '';
  const datePart = formatDateShort(parsed);
  const timePart = formatMessageTime(isoTimestamp);
  return `${datePart}, ${timePart}`;
}

export const ConversationScreen: React.FC<ConversationScreenProps> = ({
  conversation = null,
  familyRelationship = null,
  peerPresence = null,
  isOpeningConversation = false,
  currentUserId = null,
  theme = 'light',
  sharedLocation: sharedLocationState,
  messages = [],
  isLoadingMessages = false,
  isLoadingOlder = false,
  hasMoreMessages = false,
  isSending = false,
  error = null,
  locationShareSession = null,
  isSubmittingLocationShare = false,
  locationShareError = null,
  onLoadOlder,
  onSendMessage,
  onSendVoiceMessage,
  onResolveVoiceUrl,
  onSendVideoMessage,
  onResolveVideoUrl,
  onSendAttachmentMessages,
  onResolveAttachmentUrl,
  onOpenAttachmentLocalCopy,
  onSaveAttachmentToDevice,
  onRetryMediaMessage,
  onDiscardFailedMediaMessage,
  onToggleReaction,
  onDeleteMessage,
  onDeleteConversation,
  onSetConversationMute,
  onRemoveFriend,
  onRequestLocationShare,
  onAcceptLocationShare,
  onDeclineLocationShare,
  onEndLocationShare,
  onOpenFamilyMap,
  onClearError,
  onClearLocationShareError,
  onSharedMapOpenChange,
  showActiveLocationCardInPopup = false,
  onBack,
  onPopupClose,
}) => {
  const [draft, setDraft] = useState('');
  const [isSharePopupOpen, setIsSharePopupOpen] = useState(false);
  const [isSharedMapOpen, setIsSharedMapOpen] = useState(false);
  const [isMapChatPopupOpen, setIsMapChatPopupOpen] = useState(false);
  const [earthOrigin, setEarthOrigin] = useState({ x: 0, y: 0 });
  const [isChatMenuOpen, setIsChatMenuOpen] = useState(false);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const [pendingReplyMessageId, setPendingReplyMessageId] = useState<string | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [locationShareEndedNotice, setLocationShareEndedNotice] = useState<string | null>(null);
  const olderLoadRequestedRef = useRef(false);
  const lastReplyLoadMessageCountRef = useRef<number | null>(null);
  const [swipeDrag, setSwipeDrag] = useState<{ messageId: string; offsetX: number } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<
    | { kind: 'delete_conversation'; forBoth: boolean }
    | { kind: 'remove_friend'; peerUserId: string; peerUsername: string }
    | { kind: 'delete_message'; messageId: string; forBoth: boolean }
    | { kind: 'end_location_share'; sessionId: string; peerLabel: string }
    | null
  >(null);
  const messageGestureRef = useRef<{ messageId: string; x: number; y: number; timer: ReturnType<typeof setTimeout> | null } | null>(null);
  const suppressBubbleClickRef = useRef<{ messageId: string; resetTimer: ReturnType<typeof setTimeout> | null } | null>(null);
  const inputId = useId();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const headerRowRef = useRef<HTMLDivElement | null>(null);
  const fixedBannerRef = useRef<HTMLDivElement | null>(null);
  const bubbleElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const rowElementsRef = useRef<Map<string, HTMLLIElement>>(new Map());
  const messageInputRef = useRef<HTMLInputElement | null>(null);
  const sharePopupContainerRef = useRef<HTMLDivElement | null>(null);
  const sharePopupOverlayRef = useRef<HTMLDivElement | null>(null);
  const chatMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const earthTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lastConversationIdRef = useRef<string | null>(null);
  const lastTailMessageIdRef = useRef<string | null>(null);
  const playbackCoordinatorRef = useRef<VoicePlaybackCoordinator | null>(null);
  if (!playbackCoordinatorRef.current) {
    playbackCoordinatorRef.current = new VoicePlaybackCoordinator();
  }

  const conversationId = conversation?.conversationId ?? null;
  const tailMessageId = messages.length > 0 ? messages[messages.length - 1].id : null;

  const [composerMediaMode, setComposerMediaMode] = useState<ComposerMediaMode>('voice');
  const [modeSwitchNotice, setModeSwitchNotice] = useState<string | null>(null);
  const [isAttachmentSheetOpen, setIsAttachmentSheetOpen] = useState(false);
  const [isAttachmentPreviewOpen, setIsAttachmentPreviewOpen] = useState(false);
  const [isPickingAttachment, setIsPickingAttachment] = useState(false);
  const [isSendingAttachments, setIsSendingAttachments] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<AttachmentCandidate[]>([]);
  const [attachmentWarnings, setAttachmentWarnings] = useState<string[]>([]);
  const pendingAttachmentsRef = useRef<AttachmentCandidate[]>([]);
  pendingAttachmentsRef.current = pendingAttachments;
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const modeNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextMediaClickRef = useRef(false);
  const sharedActionGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startedAtMs: number;
    holdStarted: boolean;
    activeMode: ComposerMediaMode;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);

  const revokeCandidatePreviewUrls = (candidates: readonly AttachmentCandidate[]) => {
    if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
    for (const item of candidates) {
      if (item.previewUrl && item.previewUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(item.previewUrl);
        } catch {
          // ignore
        }
      }
    }
  };

  useEffect(() => {
    playbackCoordinatorRef.current?.stopAll();
    if (sharedActionGestureRef.current?.timer) {
      clearTimeout(sharedActionGestureRef.current.timer);
    }
    sharedActionGestureRef.current = null;
    if (modeNoticeTimerRef.current) {
      clearTimeout(modeNoticeTimerRef.current);
      modeNoticeTimerRef.current = null;
    }
    setComposerMediaMode('voice');
    setModeSwitchNotice(null);
    setIsAttachmentSheetOpen(false);
    setIsAttachmentPreviewOpen(false);
    if (pendingAttachmentsRef.current.length > 0) {
      const leftover = pendingAttachmentsRef.current;
      revokeCandidatePreviewUrls(leftover);
      void deleteNativeTempAttachments(leftover);
      pendingAttachmentsRef.current = [];
      setPendingAttachments([]);
    }
    setAttachmentWarnings([]);
    setDraft('');
    setIsSharePopupOpen(false);
    setIsSharedMapOpen(false);
    setIsChatMenuOpen(false);
    setActiveMessageId(null);
    setReplyTarget(null);
    setPendingReplyMessageId(null);
    setHighlightedMessageId(null);
    setLocationShareEndedNotice(null);
    setPendingConfirm(null);
  }, [conversationId]);

  useEffect(() => {
    return () => {
      revokeCandidatePreviewUrls(pendingAttachmentsRef.current);
      void deleteNativeTempAttachments(pendingAttachmentsRef.current);
      if (sharedActionGestureRef.current?.timer) {
        clearTimeout(sharedActionGestureRef.current.timer);
      }
      if (modeNoticeTimerRef.current) {
        clearTimeout(modeNoticeTimerRef.current);
      }
      if (suppressBubbleClickRef.current?.resetTimer) {
        clearTimeout(suppressBubbleClickRef.current.resetTimer);
      }
    };
  }, []);

  useEffect(() => {
    const coordinator = playbackCoordinatorRef.current;
    return () => {
      coordinator?.stopAll();
    };
  }, []);

  useEffect(() => {
    if (!isChatMenuOpen && !activeMessageId) return;

    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      if (
        isChatMenuOpen &&
        !chatMenuContainerRef.current?.contains(target)
      ) {
        setIsChatMenuOpen(false);
      }

      if (
        activeMessageId &&
        !target.closest('[data-testid="message-overlay"]')
      ) {
        setActiveMessageId(null);
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsChatMenuOpen(false);
        setActiveMessageId(null);
      }
    };

    document.addEventListener('pointerdown', handleOutsidePointerDown);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [isChatMenuOpen, activeMessageId]);

  useEffect(() => {
    if (!isSharePopupOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const clickedTrigger = sharePopupContainerRef.current?.contains(target) ?? false;
      const clickedOverlay = sharePopupOverlayRef.current?.contains(target) ?? false;
      const clickedRequestButton =
        target instanceof Element && Boolean(target.closest('[data-testid="location-share-request-btn"]'));
      if (!clickedTrigger && (!clickedOverlay || (!clickedRequestButton && !clickedOverlay))) {
        setIsSharePopupOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsSharePopupOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isSharePopupOpen]);

  useEffect(() => {
    if (!isSharedMapOpen) return;
    const handleMapBack = () => setIsSharedMapOpen(false);
    window.addEventListener('popstate', handleMapBack);
    return () => window.removeEventListener('popstate', handleMapBack);
  }, [isSharedMapOpen]);

  const openSharedMap = () => {
    playbackCoordinatorRef.current?.stopAll();
    const existingState =
      window.history.state && typeof window.history.state === 'object'
        ? window.history.state as Record<string, unknown>
        : {};
    window.history.pushState({ ...existingState, __waylineSharedMap: true }, '');
    setIsSharedMapOpen(true);
  };

  const closeSharedMap = () => {
    if ((window.history.state as { __waylineSharedMap?: boolean } | null)?.__waylineSharedMap) {
      window.history.back();
    } else {
      setIsSharedMapOpen(false);
    }
  };

  useAndroidBackHandler(() => {
    if (isSharedMapOpen) {
      closeSharedMap();
      return true;
    }
    if (isSharePopupOpen) {
      setIsSharePopupOpen(false);
      return true;
    }
    if (isChatMenuOpen) {
      setIsChatMenuOpen(false);
      return true;
    }
    if (activeMessageId) {
      setActiveMessageId(null);
      return true;
    }
    if (onPopupClose) {
      onPopupClose();
      return true;
    }
    return false;
  }, true, 100);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const switchedConversation = lastConversationIdRef.current !== conversationId;
    const appendedNewTail =
      tailMessageId !== null && lastTailMessageIdRef.current !== tailMessageId;

    if (switchedConversation || appendedNewTail || isMapChatPopupOpen) {
      container.scrollTop = container.scrollHeight;
    }

    lastConversationIdRef.current = conversationId;
    lastTailMessageIdRef.current = tailMessageId;
  }, [conversationId, tailMessageId, messages.length, isMapChatPopupOpen]);

  const isFamilyMember = Boolean(familyRelationship?.isFamilyMember);
  const isAuthorizedConnection = Boolean(conversation?.isFriend || isFamilyMember);
  const earthMode = conversation
    ? resolveConversationEarthButtonMode({
        isFriend: Boolean(conversation.isFriend),
        isFamilyMember,
        canViewPeerFamilyLocation: Boolean(familyRelationship?.canViewPeerLocation),
      })
    : 'hidden';

  const canCompose =
    Boolean(conversation) && isAuthorizedConnection && !isOpeningConversation && Boolean(onSendMessage);

  const handleReply = (message: ChatMessage) => {
    setReplyTarget(message);
    setActiveMessageId(null);
    if (canCompose) {
      // Focus synchronously inside the user's swipe/tap event so mobile browsers
      // can open the virtual keyboard without requiring a second tap.
      messageInputRef.current?.focus({ preventScroll: true });
    }
  };

  const handleCopyMessage = async (message: ChatMessage) => {
    setActiveMessageId(null);
    setCopyError(null);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(message.body);
      } else {
        const temporary = document.createElement('textarea');
        temporary.value = message.body;
        temporary.setAttribute('readonly', '');
        temporary.style.position = 'fixed';
        temporary.style.opacity = '0';
        document.body.appendChild(temporary);
        temporary.select();
        const copied = document.execCommand('copy');
        temporary.remove();
        if (!copied) throw new Error('Clipboard copy was not available');
      }
    } catch {
      // Keep the chat usable if the WebView denies clipboard access.
      setCopyError('Could not copy this message. Please try again.');
    }
  };

  const clearSelectionRange = () => {
    try {
      window.getSelection?.()?.removeAllRanges();
    } catch {
      // ignore
    }
  };

  const markSuppressNextBubbleClick = (messageId: string) => {
    if (suppressBubbleClickRef.current?.resetTimer) {
      clearTimeout(suppressBubbleClickRef.current.resetTimer);
    }
    const resetTimer = setTimeout(() => {
      if (suppressBubbleClickRef.current?.messageId === messageId) {
        suppressBubbleClickRef.current = null;
      }
    }, 650);
    suppressBubbleClickRef.current = { messageId, resetTimer };
  };

  const handleToggleReaction = (messageId: string, emoji: string) => {
    void onToggleReaction?.(messageId, emoji);
  };

  const handleJumpToReply = (messageId: string) => {
    setActiveMessageId(null);
    setCopyError(null);
    lastReplyLoadMessageCountRef.current = null;
    const target = scrollContainerRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(messageId)}"]`
    );
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightedMessageId(messageId);
      setTimeout(() => setHighlightedMessageId((current) => current === messageId ? null : current), 1800);
      return;
    }
    setPendingReplyMessageId(messageId);
    olderLoadRequestedRef.current = false;
  };

  useEffect(() => {
    if (!pendingReplyMessageId) return;
    const target = scrollContainerRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(pendingReplyMessageId)}"]`
    );
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightedMessageId(pendingReplyMessageId);
      const foundId = pendingReplyMessageId;
      setPendingReplyMessageId(null);
      lastReplyLoadMessageCountRef.current = null;
      setTimeout(() => setHighlightedMessageId((current) => current === foundId ? null : current), 1800);
      return;
    }
    if (!hasMoreMessages || !onLoadOlder) {
      setPendingReplyMessageId(null);
      lastReplyLoadMessageCountRef.current = null;
      setCopyError('The original message is no longer available in this conversation.');
      return;
    }
    if (isLoadingOlder || olderLoadRequestedRef.current) return;

    // Each successful older-page request must add messages. If the count does
    // not advance, stop rather than repeatedly requesting the same empty page.
    if (lastReplyLoadMessageCountRef.current === messages.length) {
      setPendingReplyMessageId(null);
      lastReplyLoadMessageCountRef.current = null;
      setCopyError('Could not load the original message. Please try again.');
      return;
    }

    lastReplyLoadMessageCountRef.current = messages.length;
    olderLoadRequestedRef.current = true;
    void onLoadOlder()
      .catch(() => {
        setPendingReplyMessageId(null);
        lastReplyLoadMessageCountRef.current = null;
        setCopyError('Could not load the original message. Please try again.');
      })
      .finally(() => {
        olderLoadRequestedRef.current = false;
      });
  }, [pendingReplyMessageId, messages, hasMoreMessages, isLoadingOlder, onLoadOlder]);

  const canShowLocationShareButton = Boolean(conversation) && earthMode !== 'hidden';
  const activeLocationSession = locationShareSession?.isActive && locationShareSession.status === 'active' ? locationShareSession : null;
  const isViewerMapActuallyOpen = isSharedMapOpen && Boolean(activeLocationSession);

  useEffect(() => {
    if (isSharedMapOpen && !activeLocationSession) {
      setIsSharedMapOpen(false);
    }
  }, [isSharedMapOpen, activeLocationSession]);

  useEffect(() => {
    onSharedMapOpenChange?.(isViewerMapActuallyOpen);
    return () => {
      onSharedMapOpenChange?.(false);
    };
  }, [isViewerMapActuallyOpen, onSharedMapOpenChange]);

  const sharedLocation = sharedLocationState ?? {
    locations: [],
    isPublishing: false,
    isLoading: false,
    error: null,
    diagnostics: INITIAL_SHARED_LOCATION_DIAGNOSTICS,
    pauseStates: {},
    isOwnLocationPaused: false,
    permissionStatus: 'unknown' as const,
    setLocationPaused: async () => false,
  };
  const shareView = getConversationLocationShareViewState(
    locationShareSession,
    currentUserId,
    Boolean(conversation?.isFriend),
    Date.now(),
    isFamilyMember
  );

  const trimmedLength = draft.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').length;
  const composerActionMode = getComposerActionMode(draft);
  const canSubmit = canCompose && !isSending && trimmedLength > 0 && trimmedLength <= MESSAGE_MAX_LENGTH;

  const voiceController = useVoiceComposerController({
    conversationId,
    canCompose,
    replyToMessageId: replyTarget?.id ?? null,
    onClearReply: () => setReplyTarget(null),
    onSendVoiceMessage,
  });
  const isVoiceBarActive =
    voiceController.phase !== 'idle' && voiceController.phase !== 'permission_denied';

  const videoController = useVideoComposerController({
    conversationId,
    canCompose,
    replyToMessageId: replyTarget?.id ?? null,
    onClearReply: () => setReplyTarget(null),
    onSendVideoMessage,
  });
  const isVideoBarActive =
    videoController.phase !== 'idle' && videoController.phase !== 'permission_denied';

  const isMediaBarActive = isVoiceBarActive || isVideoBarActive;
  const isVoiceRecording = voiceController.phase === 'recording_hold' || voiceController.phase === 'recording_locked';
  const isVideoRecording = videoController.phase === 'recording_hold' || videoController.phase === 'recording_locked';

  const announceModeToggle = (nextMode: ComposerMediaMode) => {
    if (modeNoticeTimerRef.current) {
      clearTimeout(modeNoticeTimerRef.current);
    }
    setModeSwitchNotice(
      nextMode === 'video'
        ? 'Video mode · Hold button to record'
        : 'Voice mode · Hold button to record'
    );
    modeNoticeTimerRef.current = setTimeout(() => {
      setModeSwitchNotice(null);
      modeNoticeTimerRef.current = null;
    }, 1800);
  };

  const activatePendingHold = () => {
    const g = sharedActionGestureRef.current;
    if (!g || g.holdStarted) return;
    if (g.timer) {
      clearTimeout(g.timer);
      g.timer = null;
    }
    g.holdStarted = true;
    setModeSwitchNotice(null);
    if (g.activeMode === 'video') {
      videoController.beginHoldFromSharedGesture(g.pointerId, g.startX, g.startY, g.startedAtMs);
    } else {
      voiceController.beginHoldFromSharedGesture?.(g.pointerId, g.startX, g.startY, g.startedAtMs);
    }
  };

  const handleSharedMediaPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    // Reset stale suppression before every new pointer sequence. Some WebViews
    // do not synthesize a click after pointer capture ends.
    suppressNextMediaClickRef.current = false;
    if (!canCompose || isSending || isMediaBarActive) return;
    if (composerMediaMode === 'voice' && !onSendVoiceMessage) return;
    if (composerMediaMode === 'video' && !onSendVideoMessage && !onSendVoiceMessage) return;

    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);

    if (sharedActionGestureRef.current?.timer) {
      clearTimeout(sharedActionGestureRef.current.timer);
    }

    const activeMode = composerMediaMode;
    const timer = setTimeout(() => {
      activatePendingHold();
    }, VIDEO_HOLD_START_DELAY_MS);

    sharedActionGestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startedAtMs: Date.now(),
      holdStarted: false,
      activeMode,
      timer,
    };
  };

  const handleSharedMediaPointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const g = sharedActionGestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;

    if (!g.holdStarted) {
      const travel = Math.hypot(event.clientX - g.startX, event.clientY - g.startY);
      if (travel < VIDEO_TAP_MAX_MOVE_PX) return;
      activatePendingHold();
    }

    if (g.activeMode === 'video') {
      videoController.handleVideoPointerMove(event);
    } else {
      voiceController.handleMicPointerMove(event);
    }
  };

  const handleSharedMediaPointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const g = sharedActionGestureRef.current;
    if (!g || g.pointerId !== event.pointerId) return;

    // Prevent the synthetic click following pointerup from sending a locked
    // recording a second time. The gesture handler remains mounted throughout.
    suppressNextMediaClickRef.current = true;

    if (g.timer) {
      clearTimeout(g.timer);
      g.timer = null;
    }

    if (!g.holdStarted) {
      sharedActionGestureRef.current = null;
      const nextMode = toggleComposerMediaMode(composerMediaMode);
      setComposerMediaMode(nextMode);
      announceModeToggle(nextMode);
      return;
    }

    const mode = g.activeMode;
    sharedActionGestureRef.current = null;
    if (mode === 'video') {
      videoController.handleVideoPointerUp(event);
    } else {
      voiceController.handleMicPointerUp(event);
    }
  };

  const handleSharedMediaPointerCancel = () => {
    const g = sharedActionGestureRef.current;
    if (g?.timer) {
      clearTimeout(g.timer);
      g.timer = null;
    }
    const mode = g?.activeMode ?? composerMediaMode;
    const wasHoldStarted = Boolean(g?.holdStarted);
    sharedActionGestureRef.current = null;

    if (wasHoldStarted) {
      if (mode === 'video') {
        videoController.handleVideoPointerCancel();
      } else {
        voiceController.handleMicPointerCancel();
      }
    }
  };

  const handleSharedMediaKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if ((event.key === 'm' || event.key === 'M') && !isMediaBarActive) {
      event.preventDefault();
      const nextMode = toggleComposerMediaMode(composerMediaMode);
      setComposerMediaMode(nextMode);
      announceModeToggle(nextMode);
      return;
    }
    if (composerMediaMode === 'video') {
      videoController.handleVideoKeyDown(event);
    } else {
      voiceController.handleMicKeyDown(event);
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || !onSendMessage) return;

    const submittedDraft = draft;
    const submittedReplyTarget = replyTarget;
    setDraft('');
    setReplyTarget(null);
    requestAnimationFrame(() => messageInputRef.current?.focus({ preventScroll: true }));

    const ok = await onSendMessage(submittedDraft, submittedReplyTarget?.id ?? null);
    if (!ok) {
      // Restore the failed message only when the user has not started a new draft.
      setDraft((current) => current.length === 0 ? submittedDraft : current);
      setReplyTarget((current) => current ?? submittedReplyTarget);
    }
  };

  const applyPickedBatch = (
    candidates: AttachmentCandidate[],
    rejectedReasons: string[]
  ) => {
    setIsAttachmentSheetOpen(false);
    if (candidates.length === 0 && rejectedReasons.length === 0) return;

    setPendingAttachments((prev) => {
      const merged = [...prev, ...candidates];
      if (merged.length > ATTACHMENT_MAX_FILES_PER_BATCH) {
        const overflow = merged.slice(ATTACHMENT_MAX_FILES_PER_BATCH);
        revokeCandidatePreviewUrls(overflow);
        setAttachmentWarnings((prevWarnings) => [
          ...prevWarnings,
          ...rejectedReasons,
          `Only ${ATTACHMENT_MAX_FILES_PER_BATCH} files can be sent at once.`,
        ]);
        return merged.slice(0, ATTACHMENT_MAX_FILES_PER_BATCH);
      }
      setAttachmentWarnings((prevWarnings) => [...prevWarnings, ...rejectedReasons]);
      return merged;
    });
    setIsAttachmentPreviewOpen(true);
  };

  const handleFileInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    const result = buildCandidatesFromFileList(files);
    event.target.value = '';
    applyPickedBatch(result.candidates, result.rejectedReasons);
  };

  const handleSelectGallery = async () => {
    if (isPickingAttachment) return;
    if (!isAndroidNativePlatform()) {
      setIsAttachmentSheetOpen(false);
      galleryInputRef.current?.click();
      return;
    }
    setIsPickingAttachment(true);
    try {
      const res = await pickNativeGalleryAttachments();
      if (!res) {
        setIsAttachmentSheetOpen(false);
        galleryInputRef.current?.click();
        return;
      }
      if (!res.canceled) {
        applyPickedBatch(res.candidates, res.rejectedReasons);
      } else {
        setIsAttachmentSheetOpen(false);
      }
    } catch (err) {
      applyPickedBatch([], [
        err instanceof Error ? err.message : 'Could not access your photo gallery.',
      ]);
    } finally {
      setIsPickingAttachment(false);
    }
  };

  const handleSelectCamera = async () => {
    if (isPickingAttachment) return;
    if (!isAndroidNativePlatform()) {
      setIsAttachmentSheetOpen(false);
      cameraInputRef.current?.click();
      return;
    }
    setIsPickingAttachment(true);
    try {
      const res = await captureNativeCameraAttachment();
      if (!res) {
        setIsAttachmentSheetOpen(false);
        cameraInputRef.current?.click();
        return;
      }
      if (!res.canceled) {
        applyPickedBatch(res.candidates, res.rejectedReasons);
      } else {
        setIsAttachmentSheetOpen(false);
      }
    } catch (err) {
      applyPickedBatch([], [
        err instanceof Error ? err.message : 'Could not capture a photo with the camera.',
      ]);
    } finally {
      setIsPickingAttachment(false);
    }
  };

  const handleSelectFiles = async () => {
    if (isPickingAttachment) return;
    if (!isAndroidNativePlatform()) {
      setIsAttachmentSheetOpen(false);
      filesInputRef.current?.click();
      return;
    }
    setIsPickingAttachment(true);
    try {
      const res = await pickNativeDocumentAttachments();
      if (!res) {
        setIsAttachmentSheetOpen(false);
        filesInputRef.current?.click();
        return;
      }
      if (!res.canceled) {
        applyPickedBatch(res.candidates, res.rejectedReasons);
      } else {
        setIsAttachmentSheetOpen(false);
      }
    } catch (err) {
      applyPickedBatch([], [
        err instanceof Error ? err.message : 'Could not read the selected file.',
      ]);
    } finally {
      setIsPickingAttachment(false);
    }
  };

  const handleRemovePreviewItem = (id: string) => {
    const target = pendingAttachmentsRef.current.find((item) => item.id === id);
    if (target) {
      revokeCandidatePreviewUrls([target]);
      void deleteNativeTempAttachments([target]);
    }
    setPendingAttachments((prev) => prev.filter((item) => item.id !== id));
  };

  const handleCancelAttachmentPreview = () => {
    revokeCandidatePreviewUrls(pendingAttachments);
    void deleteNativeTempAttachments(pendingAttachments);
    setPendingAttachments([]);
    setAttachmentWarnings([]);
    setIsAttachmentPreviewOpen(false);
  };

  const handleSendPendingAttachments = async () => {
    if (!onSendAttachmentMessages || pendingAttachments.length === 0 || isSendingAttachments) {
      return;
    }
    setIsSendingAttachments(true);
    const batch = pendingAttachments;
    const replyToId = replyTarget?.id ?? null;
    try {
      const res = await onSendAttachmentMessages(batch, { replyToMessageId: replyToId });
      if (res.ok) {
        revokeCandidatePreviewUrls(batch);
        setPendingAttachments([]);
        setAttachmentWarnings([]);
        setIsAttachmentPreviewOpen(false);
        setReplyTarget(null);
      } else if (res.error) {
        setAttachmentWarnings((prev) => [...prev, res.error!]);
      }
    } finally {
      setIsSendingAttachments(false);
    }
  };

  const handleDeleteConversation = async (forBoth: boolean) => {
    const deleted = await onDeleteConversation?.(forBoth);
    if (deleted) onBack?.();
  };

  const handleRequestLocationShare = async () => {
    if (!onRequestLocationShare || isSubmittingLocationShare || !shareView.canRequest) {
      return;
    }
    setLocationShareEndedNotice(null);
    // Keep the Earth popup expanded; refreshed session state changes the
    // available action from Request Location to Cancel Location Request.
    await onRequestLocationShare();
  };

  const handleCancelLocationShareRequest = async () => {
    if (
      !onEndLocationShare ||
      isSubmittingLocationShare ||
      shareView.kind !== 'pending_outgoing'
    ) {
      return;
    }
    // LocationShareSession exposes sessionId (not id).
    // Keep the popup open so the refreshed state restores Request Location.
    await onEndLocationShare(shareView.session.sessionId);
  };

  const handleEndLocationShareSession = async (sessionId: string, peerLabel: string) => {
    if (!onEndLocationShare || isSubmittingLocationShare) {
      return;
    }
    const ended = await onEndLocationShare(sessionId);
    if (ended) {
      setIsSharedMapOpen(false);
      setIsSharePopupOpen(false);
      setLocationShareEndedNotice(`Live location sharing with ${peerLabel} has ended.`);
    }
  };

  const peerTitle = conversation
    ? conversation.peerDisplayName || `@${conversation.peerUsername}`
    : 'Conversation';

  const renderConversationPanel = (isMapPopup = false, onMapPopupClose?: () => void) => (
    <section
      className={`relative ${isMapPopup ? 'min-h-0' : 'min-h-[360px]'} h-full rounded-3xl bg-transparent overflow-hidden`}
      aria-label="Conversation"
      data-testid="conversation-panel"
    >
      <div ref={headerRowRef} className="absolute top-2 left-1 right-1 z-30 min-h-[64px] mx-1 flex items-center gap-2.5">
        {onBack && (
          <button
            type="button"
            onClick={isMapPopup ? onMapPopupClose : onBack}
            aria-label={isMapPopup ? 'Close chat' : 'Back to chats'}
            title={isMapPopup ? 'Close chat' : 'Back to chats'}
            className="w3d-btn-pill w-11 h-11 rounded-full border border-white/70 dark:border-white/10 bg-white/76 dark:bg-slate-900/76 backdrop-blur-2xl shadow-[0_6px_20px_rgba(15,23,42,0.10)] flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-white/90 dark:hover:bg-slate-800 active:scale-95 transition-all shrink-0"
            data-testid="conversation-back-btn"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
        )}
        <div className="w3d-card-pill min-w-0 min-h-[54px] flex-1 px-3.5 rounded-full border border-white/70 dark:border-white/10 bg-white/76 dark:bg-slate-900/76 backdrop-blur-2xl shadow-[0_6px_20px_rgba(15,23,42,0.10)] flex items-center gap-2.5">
          <div className="w3d-icon-badge w-9 h-9 rounded-full bg-blue-50/80 dark:bg-blue-950/60 border border-blue-100/80 dark:border-blue-900/60 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
            <MessageCircle className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                {peerTitle}
              </h2>
              {conversation && isFamilyMember && !conversation.isFriend && (
                <span className="w3d-badge-accent px-2 py-0.5 rounded-md bg-blue-100 dark:bg-blue-950/70 text-[11px] font-medium text-blue-700 dark:text-blue-300 shrink-0" data-testid="conversation-family-badge">
                  Family
                </span>
              )}
              {conversation && !isAuthorizedConnection && (
                <span className="w3d-badge-neutral px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-[11px] font-medium text-slate-600 dark:text-slate-300 shrink-0">
                  Read-only
                </span>
              )}
            </div>
            <p className="w3d-muted text-xs text-slate-500 dark:text-slate-400 truncate">
              {conversation
                ? `@${conversation.peerUsername}${isAuthorizedConnection ? (peerPresence ? ` · ${peerPresence.isOnline ? 'Active now' : formatLastSeen(peerPresence.lastSeenAt)}` : '') : ' · No longer friends'}`
                : 'Choose a friend or conversation to begin'}
            </p>
          </div>
        </div>
        {!isMapPopup && <div ref={chatMenuContainerRef} className="relative shrink-0">
          <button
            type="button"
            aria-label="Conversation options"
            aria-expanded={isChatMenuOpen}
            onClick={() => setIsChatMenuOpen((open) => !open)}
            className="w3d-btn-pill w-10 h-10 rounded-full border border-white/70 dark:border-white/10 bg-white/76 dark:bg-slate-900/76 backdrop-blur-2xl shadow-sm flex items-center justify-center text-slate-600 dark:text-slate-300"
            data-testid="conversation-options-btn"
          >
            <MoreVertical className="w-5 h-5" />
          </button>
          {conversation && (
            <div
              className={`w3d-popover absolute right-0 top-12 z-50 w-56 p-1.5 rounded-2xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-2xl border border-slate-200 dark:border-slate-700 shadow-xl space-y-0.5 origin-top-right transition-[opacity,transform,visibility] duration-200 ease-out ${isChatMenuOpen ? 'visible opacity-100 translate-y-0 scale-100' : 'invisible opacity-0 -translate-y-1.5 scale-95 pointer-events-none'}`}
              role="menu"
              aria-hidden={!isChatMenuOpen}
              data-testid="conversation-options-menu">
              <p className="w3d-muted px-3 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Notifications</p>
              {conversation.mutedUntil && Date.parse(conversation.mutedUntil) > Date.now() ? (
                <button type="button" role="menuitem" onClick={() => { void onSetConversationMute?.(null); setIsChatMenuOpen(false); }} className="w3d-menu-item w-full px-3 py-2 rounded-xl text-left text-xs flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800"><Bell className="w-4 h-4" />Unmute notifications</button>
              ) : (
                <>
                  <button type="button" role="menuitem" onClick={() => { void onSetConversationMute?.(new Date(Date.now()+8*60*60*1000).toISOString()); setIsChatMenuOpen(false); }} className="w3d-menu-item w-full px-3 py-2 rounded-xl text-left text-xs flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800"><BellOff className="w-4 h-4" />Mute for 8 hours</button>
                  <button type="button" role="menuitem" onClick={() => { void onSetConversationMute?.(new Date(Date.now()+7*24*60*60*1000).toISOString()); setIsChatMenuOpen(false); }} className="w3d-menu-item w-full px-3 py-2 rounded-xl text-left text-xs flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800"><BellOff className="w-4 h-4" />Mute for 1 week</button>
                  <button type="button" role="menuitem" onClick={() => { void onSetConversationMute?.('2099-12-31T23:59:59.000Z'); setIsChatMenuOpen(false); }} className="w3d-menu-item w-full px-3 py-2 rounded-xl text-left text-xs flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800"><BellOff className="w-4 h-4" />Mute always</button>
                </>
              )}
              <div className="w3d-divider-top my-1 border-t border-slate-100 dark:border-slate-800" />
              <button type="button" role="menuitem" onClick={() => { setIsChatMenuOpen(false); setPendingConfirm({ kind: 'delete_conversation', forBoth: false }); }} className="w3d-menu-item w-full px-3 py-2 rounded-xl text-left text-xs flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800"><Trash2 className="w-4 h-4" />Delete chat for me</button>
              <button type="button" role="menuitem" onClick={() => { setIsChatMenuOpen(false); setPendingConfirm({ kind: 'delete_conversation', forBoth: true }); }} className="w3d-menu-item w3d-menu-item-danger w-full px-3 py-2 rounded-xl text-left text-xs text-rose-600 flex items-center gap-2 hover:bg-rose-50 dark:hover:bg-rose-950/40"><Trash2 className="w-4 h-4" />Delete chat for both</button>
              {conversation.isFriend && (
                <button type="button" role="menuitem" onClick={() => { setIsChatMenuOpen(false); setPendingConfirm({ kind: 'remove_friend', peerUserId: conversation.peerUserId, peerUsername: conversation.peerUsername }); }} className="w3d-menu-item w-full px-3 py-2 rounded-xl text-left text-xs flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800"><UserMinus className="w-4 h-4" />Remove friend</button>
              )}
            </div>
          )}
        </div>}
      </div>

      {(conversation && (shareView.kind === 'pending_incoming' || shareView.kind === 'pending_outgoing' || ((!isMapPopup || showActiveLocationCardInPopup) && shareView.kind === 'active'))) && (
        <div
          ref={fixedBannerRef}
          className="absolute top-[76px] sm:top-[84px] left-0 right-0 z-20 px-3 sm:px-4 pointer-events-none"
          data-testid="location-share-fixed-banner"
        >
          <div className="pointer-events-auto">
                  {conversation && shareView.kind === 'pending_incoming' && (
                    <div
                      role="region"
                      aria-label="Incoming location-sharing request"
                      className="w3d-status-info p-3 rounded-2xl bg-blue-50/75 dark:bg-blue-950/55 backdrop-blur-xl border border-blue-200/70 dark:border-blue-800/60 space-y-2 shrink-0"
                      data-testid="location-share-incoming-card"
                    >
                      <div className="flex items-start gap-2.5">
                        <div className="w3d-icon-badge w-8 h-8 rounded-lg bg-blue-100 dark:bg-blue-900/70 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
                          <MapPin className="w-4 h-4" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-semibold text-blue-950 dark:text-blue-100">
                            {shareView.requesterName}
                          </p>
                          <p className="mt-0.5 text-xs text-blue-900/80 dark:text-blue-100/80 leading-relaxed">
                            {shareView.requesterName} is requesting to share live location with you. No location is shared unless you accept.
                          </p>
                        </div>
                      </div>
                      {shareView.canAccept && shareView.canDecline && (
                        <div className="flex items-center gap-2 justify-end">
                          <button
                            type="button"
                            disabled={isSubmittingLocationShare || !onDeclineLocationShare}
                            onClick={() => void onDeclineLocationShare?.(shareView.session.sessionId)}
                            className="w3d-btn-secondary min-h-[36px] px-3.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors"
                            data-testid="location-share-decline-btn"
                          >
                            Decline
                          </button>
                          <button
                            type="button"
                            disabled={isSubmittingLocationShare || !onAcceptLocationShare}
                            onClick={() => void onAcceptLocationShare?.(shareView.session.sessionId)}
                            className="w3d-btn-primary min-h-[36px] px-3.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-xs font-semibold text-white transition-colors inline-flex items-center gap-1.5"
                            data-testid="location-share-accept-btn"
                          >
                            {isSubmittingLocationShare ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Check className="w-3.5 h-3.5" />
                            )}
                            <span>Accept</span>
                          </button>
                        </div>
                      )}
                    </div>
                  )}
            
                  {conversation && shareView.kind === 'pending_outgoing' && (
                    <div
                      role="status"
                      className="w3d-status-warning px-3 py-2 rounded-2xl bg-amber-50/75 dark:bg-amber-950/50 backdrop-blur-xl border border-amber-200/70 dark:border-amber-800/60 text-xs text-amber-950 dark:text-amber-100 flex items-start gap-2.5 shrink-0"
                      data-testid="location-share-pending-card"
                    >
                      <Clock className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                      <div>
                        <p className="font-semibold">Location-sharing request pending</p>
                        <p className="mt-0.5 text-amber-900/80 dark:text-amber-100/80">
                          Waiting for {peerTitle} to respond. No location is shared until they accept.
                        </p>
                      </div>
                    </div>
                  )}

                  {(!isMapPopup || showActiveLocationCardInPopup) && conversation && shareView.kind === 'active' && (() => {
                    const activeGpsStage = sharedLocation.diagnostics.gpsStage;
                    const activePublishStage = sharedLocation.diagnostics.publishStage;
                    const isPermissionDenied =
                      sharedLocation.permissionStatus === 'denied' || activeGpsStage === 'permission_denied';
                    const isLocationServicesDisabled = activeGpsStage === 'location_services_disabled';
                    const isUploadFailed =
                      activePublishStage === 'failed' || Boolean(sharedLocation.diagnostics.publishError);
                    const isRetryingUpload =
                      isUploadFailed && Boolean(sharedLocation.diagnostics.publishRetrying);
                    const isSignalUnavailable = activeGpsStage === 'signal_unavailable';
                    const isPausedByYou =
                      sharedLocation.isOwnLocationPaused || activePublishStage === 'paused';
                    const isApproximate = sharedLocation.permissionStatus === 'approximate';
                    const isBlocked = isPermissionDenied || isLocationServicesDisabled;
                    const isWarning = !isBlocked && (isUploadFailed || isSignalUnavailable || isPausedByYou);

                    const cardTitle = isPermissionDenied
                      ? 'Location permission needed'
                      : isLocationServicesDisabled
                        ? 'Location services are off'
                        : isUploadFailed
                          ? isRetryingUpload
                            ? 'Retrying location upload'
                            : activeGpsStage === 'active'
                              ? 'Location upload failed'
                              : 'Location update issue'
                          : isSignalUnavailable
                            ? 'Waiting for GPS signal'
                            : isPausedByYou
                              ? 'Live location sharing paused'
                              : 'Live location sharing active';

                    const cardSubtitle = isPermissionDenied
                      ? (sharedLocation.diagnostics.gpsError?.message ||
                          'Allow location access in system settings to share your position.')
                      : isLocationServicesDisabled
                        ? (sharedLocation.diagnostics.gpsError?.message ||
                            'Enable device Location in system settings to resume sharing.')
                        : isUploadFailed
                          ? (sharedLocation.diagnostics.publishError?.message ||
                              (isRetryingUpload
                                ? 'Connection issue; retrying location upload automatically.'
                                : 'Could not upload your position.'))
                          : isSignalUnavailable
                            ? (sharedLocation.diagnostics.gpsError?.message ||
                                'GPS signal is temporarily weak or unavailable.')
                            : isPausedByYou
                              ? 'Live updates paused; resume from notification or shared map.'
                              : isApproximate
                                ? 'Approximate location enabled · reduced precision.'
                                : `Location sharing is active with ${peerTitle}.`;

                    const cardClasses = isBlocked
                      ? 'w3d-status-danger bg-rose-50/75 dark:bg-rose-950/55 border-rose-200/70 dark:border-rose-800/60 text-rose-950 dark:text-rose-100'
                      : isWarning
                        ? 'w3d-status-warning bg-amber-50/75 dark:bg-amber-950/50 border-amber-200/70 dark:border-amber-800/60 text-amber-950 dark:text-amber-100'
                        : 'w3d-status-success bg-emerald-50/75 dark:bg-emerald-950/50 border-emerald-200/70 dark:border-emerald-800/60 text-emerald-950 dark:text-emerald-100';

                    return (
                      <div
                        role="region"
                        aria-label="Active location sharing"
                        className={`${cardClasses} px-3 py-2 rounded-2xl backdrop-blur-xl border text-xs flex items-center gap-2.5 shrink-0`}
                        data-testid="location-share-active-card"
                      >
                        <span className="relative flex h-2.5 w-2.5 shrink-0">
                          {!isBlocked && !isWarning && (
                            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                          )}
                          <span
                            className={`relative inline-flex rounded-full h-2.5 w-2.5 ${
                              isBlocked
                                ? 'bg-rose-500'
                                : isWarning
                                  ? 'bg-amber-500'
                                  : 'bg-emerald-500'
                            }`}
                          />
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold">{cardTitle}</p>
                          <p className="opacity-85 truncate">
                            {cardSubtitle}
                          </p>
                        </div>
                        {activeLocationSession && onEndLocationShare && (
                          <button
                            type="button"
                            disabled={isSubmittingLocationShare}
                            onClick={() =>
                              setPendingConfirm({
                                kind: 'end_location_share',
                                sessionId: activeLocationSession.sessionId,
                                peerLabel: peerTitle,
                              })
                            }
                            className="w3d-btn-danger-soft min-h-[34px] px-3 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 hover:bg-rose-100 dark:hover:bg-rose-900/70 disabled:opacity-50 text-xs font-semibold text-rose-700 dark:text-rose-200 inline-flex items-center gap-1.5 shrink-0 transition-colors"
                            data-testid="conversation-end-location-sharing-btn"
                          >
                            {isSubmittingLocationShare ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <X className="w-3.5 h-3.5" />
                            )}
                            <span>{isSubmittingLocationShare ? 'Ending…' : 'End Sharing'}</span>
                          </button>
                        )}
                      </div>
                    );
                  })()}
          </div>
        </div>
      )}

      <div
        ref={scrollContainerRef}
        className={`absolute inset-0 min-h-0 overflow-y-auto overscroll-contain px-3 ${isMapPopup ? ((shareView.kind === 'pending_incoming' || shareView.kind === 'pending_outgoing') ? 'pt-[220px] sm:pt-[228px]' : (showActiveLocationCardInPopup && shareView.kind === 'active') ? 'pt-[156px] sm:pt-[164px]' : 'pt-[76px] sm:pt-[84px]') : (shareView.kind === 'pending_incoming' || shareView.kind === 'pending_outgoing') ? 'pt-[220px] sm:pt-[228px]' : shareView.kind === 'active' ? 'pt-[156px] sm:pt-[164px]' : 'pt-[76px] sm:pt-[84px]'} ${replyTarget ? 'pb-[144px] sm:pb-[148px]' : 'pb-[88px] sm:pb-[92px]'} sm:px-4 flex flex-col gap-2.5`}
        data-testid="conversation-messages-scroll"
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) messageInputRef.current?.blur();
        }}
      >
      {(error || copyError) && (
        <div
          role="alert"
          className="w3d-status-danger mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-rose-50/75 dark:bg-rose-950/60 backdrop-blur-xl border border-rose-200/70 dark:border-rose-800/60 text-xs text-rose-900 dark:text-rose-100 flex items-center justify-between gap-2 shrink-0"
          data-testid="conversation-error"
        >
          <span>{error || copyError}</span>
          {(onClearError || copyError) && (
            <button
              type="button"
              onClick={() => { setCopyError(null); onClearError?.(); }}
              aria-label="Dismiss error"
              className="w3d-btn-ghost p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {locationShareError && (
        <div
          role="alert"
          className="w3d-status-danger mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-rose-50/75 dark:bg-rose-950/60 backdrop-blur-xl border border-rose-200/70 dark:border-rose-800/60 text-xs text-rose-900 dark:text-rose-100 flex items-center justify-between gap-2 shrink-0"
          data-testid="location-share-error"
        >
          <span>{locationShareError}</span>
          {onClearLocationShareError && (
            <button
              type="button"
              onClick={onClearLocationShareError}
              aria-label="Dismiss location-sharing error"
              className="w3d-btn-ghost p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {locationShareEndedNotice && shareView.kind !== 'active' && (
        <div
          role="status"
          className="w3d-status-info mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-blue-50/75 dark:bg-blue-950/60 backdrop-blur-xl border border-blue-200/70 dark:border-blue-800/60 text-xs text-blue-950 dark:text-blue-100 flex items-center justify-between gap-2 shrink-0"
          data-testid="location-share-ended-notice"
        >
          <span>{locationShareEndedNotice}</span>
          <button
            type="button"
            onClick={() => setLocationShareEndedNotice(null)}
            aria-label="Dismiss location-sharing notice"
            className="w3d-btn-ghost p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {conversation && familyRelationship?.isFamilyMember && familyRelationship.isLocationPaused && (
        <div
          role="status"
          className="w3d-status-warning mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-amber-50/75 dark:bg-amber-950/50 backdrop-blur-xl border border-amber-200/70 dark:border-amber-800/60 text-xs text-amber-950 dark:text-amber-100 shrink-0"
          data-testid="conversation-family-paused-notice"
        >
          {familyRelationship.canViewPeerLocation
            ? `Family location updates from ${peerTitle} are currently paused. Resume them from Family settings or the Family live map.`
            : `Family location updates are paused by ${peerTitle}. Family membership and chat remain active.`}
        </div>
      )}

      {conversation && !isAuthorizedConnection && (
        <div
          role="status"
          className="w3d-status-neutral mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-slate-100/75 dark:bg-slate-800/70 backdrop-blur-xl border border-slate-200/70 dark:border-slate-700/60 text-xs text-slate-700 dark:text-slate-300 shrink-0"
          data-testid="conversation-readonly-notice"
        >
          You are no longer friends with @{conversation.peerUsername}. Earlier messages remain readable, and sending new messages is disabled.
        </div>
      )}

      {conversation && shareView.kind === 'declined' && (
        <div
          role="status"
          className="w3d-status-neutral mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-slate-100/75 dark:bg-slate-800/70 backdrop-blur-xl border border-slate-200/70 dark:border-slate-700/60 text-xs text-slate-700 dark:text-slate-300 flex items-center gap-2.5 shrink-0"
          data-testid="location-share-declined-card"
        >
          <MapPin className="w3d-muted w-4 h-4 shrink-0 text-slate-500 dark:text-slate-400" />
          <span>
            {shareView.declinedByCurrentUser
              ? `You declined ${peerTitle}'s location-sharing request.`
              : `${peerTitle} declined the location-sharing request.`}
          </span>
        </div>
      )}

        {!conversation ? (
          <div className="flex-1 flex items-center justify-center p-6 text-center">
            <div className="max-w-xs">
              <div className="w3d-icon-badge w-11 h-11 rounded-2xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 flex items-center justify-center mx-auto">
                <MessageCircle className="w-5 h-5" />
              </div>
              <p className="w3d-canvas-text mt-3 text-sm font-medium text-slate-800 dark:text-slate-100">
                No conversation selected
              </p>
              <p className="w3d-canvas-muted mt-1 text-xs text-slate-500 dark:text-slate-400">
                Select an existing conversation or start chatting with a friend.
              </p>
            </div>
          </div>
        ) : isOpeningConversation ? (
          <div className="w3d-canvas-muted flex items-center justify-center gap-2 py-10 text-xs text-slate-500 dark:text-slate-400" role="status" data-testid="conversation-opening">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Opening conversation…</span>
          </div>
        ) : isLoadingMessages && messages.length === 0 ? (
          <div
            className="w3d-canvas-muted flex-1 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400"
            data-testid="conversation-loading"
          >
            <Loader2 className="w3d-accent-icon w-4 h-4 animate-spin text-blue-600 dark:text-blue-400" />
            <span>Loading messages…</span>
          </div>
        ) : (
          <>
            {hasMoreMessages && onLoadOlder && (
              <div className="flex justify-center pb-1">
                <button
                  type="button"
                  disabled={isLoadingOlder}
                  onClick={() => void onLoadOlder()}
                  className="w3d-btn-secondary min-h-[36px] px-3.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors flex items-center gap-2"
                  data-testid="load-older-messages-btn"
                >
                  {isLoadingOlder && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{isLoadingOlder ? 'Loading older…' : 'Load older messages'}</span>
                </button>
              </div>
            )}

            {messages.length === 0 ? (
              <div className="flex-1 flex items-center justify-center p-6 text-center" data-testid="conversation-empty-thread">
                <div className="max-w-xs">
                  <p className="w3d-canvas-text text-sm font-medium text-slate-800 dark:text-slate-100">
                    No messages yet
                  </p>
                  <p className="w3d-canvas-muted mt-1 text-xs text-slate-500 dark:text-slate-400">
                    {isAuthorizedConnection
                      ? `Send a message below to start chatting with @${conversation.peerUsername}.`
                      : `There are no saved messages in this conversation with @${conversation.peerUsername}.`}
                  </p>
                </div>
              </div>
            ) : (
              <ul className="space-y-1" data-testid="conversation-messages-list">
                {messages.map((message) => {
                  const isOwn = currentUserId !== null && message.senderId === currentUserId;
                  const isOptimistic = isOptimisticLocalMessage(message);
                  const canCopy =
                    message.messageType !== 'voice' &&
                    message.messageType !== 'video' &&
                    message.messageType !== 'image' &&
                    message.messageType !== 'file';
                  const isOverlayOpen = !isOptimistic && activeMessageId === message.id;
                  return (
                    <li
                      key={message.id}
                      ref={(el) => {
                        if (el) {
                          rowElementsRef.current.set(message.id, el);
                        } else {
                          rowElementsRef.current.delete(message.id);
                        }
                      }}
                      className={`chat-message-surface flex flex-col ${isOwn ? 'items-end' : 'items-start'} touch-pan-y ${highlightedMessageId === message.id ? 'rounded-2xl ring-2 ring-blue-400/80 bg-blue-50/40 dark:bg-blue-950/20' : ''}`}
                      data-testid={isOwn ? 'message-bubble-own' : 'message-bubble-peer'}
                      data-message-id={message.id}
                      style={{
                        transform: `translateX(${swipeDrag?.messageId === message.id ? swipeDrag.offsetX : 0}px)`,
                        transition: swipeDrag?.messageId === message.id ? 'none' : 'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)',
                        scrollMarginBlock: '45%',
                      }}
                      onDragStart={(event) => event.preventDefault()}
                      onPointerDown={(event) => {
                        if (isOptimistic) return;
                        const startX = event.clientX, startY = event.clientY;
                        const timer = setTimeout(() => {
                          clearSelectionRange();
                          markSuppressNextBubbleClick(message.id);
                          setActiveMessageId(message.id);
                        }, 550);
                        messageGestureRef.current = { messageId: message.id, x: startX, y: startY, timer };
                      }}
                      onPointerUp={(event) => {
                        if (isOptimistic) return;
                        const gesture = messageGestureRef.current;
                        if (!gesture || gesture.messageId !== message.id) return;
                        if (gesture.timer) clearTimeout(gesture.timer);
                        const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
                        if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.25) {
                          markSuppressNextBubbleClick(message.id);
                          handleReply(message);
                        }
                        messageGestureRef.current = null;
                        setSwipeDrag(null);
                      }}
                      onPointerMove={(event) => {
                        if (isOptimistic) return;
                        const gesture = messageGestureRef.current;
                        if (!gesture || gesture.messageId !== message.id) return;
                        const dx = event.clientX - gesture.x;
                        const dy = event.clientY - gesture.y;
                        if ((Math.abs(dx) > 12 || Math.abs(dy) > 12) && gesture.timer) {
                          clearTimeout(gesture.timer);
                          gesture.timer = null;
                        }
                        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.15) {
                          markSuppressNextBubbleClick(message.id);
                          setSwipeDrag({ messageId: message.id, offsetX: Math.max(-112, Math.min(112, dx)) });
                        }
                      }}
                      onPointerCancel={() => {
                        if (messageGestureRef.current?.timer) clearTimeout(messageGestureRef.current.timer);
                        messageGestureRef.current = null;
                        setSwipeDrag(null);
                      }}
                      onContextMenu={(event) => {
                        if (isOptimistic) return;
                        event.preventDefault();
                        clearSelectionRange();
                        setActiveMessageId(message.id);
                      }}
                    >
                      {!isOptimistic && (
                        <MessageReactionOverlay
                          message={message}
                          isOwn={isOwn}
                          isOpen={isOverlayOpen}
                          canCopy={canCopy}
                          bubbleElement={bubbleElementsRef.current.get(message.id) ?? null}
                          rowElement={rowElementsRef.current.get(message.id) ?? null}
                          containerElement={scrollContainerRef.current}
                          safeTopElement={headerRowRef.current}
                          safeBannerElement={fixedBannerRef.current}
                          onSelectEmoji={handleToggleReaction}
                          onReply={handleReply}
                          onCopy={(targetMsg) => void handleCopyMessage(targetMsg)}
                          onDelete={(targetId, forBoth) => {
                            setActiveMessageId(null);
                            setPendingConfirm({ kind: 'delete_message', messageId: targetId, forBoth });
                          }}
                          onClose={() => setActiveMessageId(null)}
                        />
                      )}
                      {message.replyBody && (
                        <button
                          type="button"
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (message.replyToMessageId) handleJumpToReply(message.replyToMessageId);
                          }}
                          disabled={!message.replyToMessageId}
                          aria-label="Jump to original message"
                          className={`w3d-reply-quote max-w-[82%] sm:max-w-[75%] mb-1 px-3 py-1.5 rounded-xl text-[11px] text-left border-l-2 border-blue-400 bg-slate-100/80 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 disabled:cursor-default hover:bg-slate-200/80 dark:hover:bg-slate-700/80 ${isOwn ? 'self-end' : 'self-start'}`}
                          data-testid={`reply-quote-${message.id}`}
                        >
                          <span className="font-semibold block">{message.replySenderId === currentUserId ? 'You' : peerTitle}</span>
                          <span className="line-clamp-2">{message.replyBody}</span>
                        </button>
                      )}
                      <div
                        ref={(el) => {
                          if (el) {
                            bubbleElementsRef.current.set(message.id, el);
                          } else {
                            bubbleElementsRef.current.delete(message.id);
                          }
                        }}
                        onClickCapture={(event) => {
                          if (suppressBubbleClickRef.current?.messageId === message.id) {
                            if (suppressBubbleClickRef.current.resetTimer) {
                              clearTimeout(suppressBubbleClickRef.current.resetTimer);
                            }
                            suppressBubbleClickRef.current = null;
                            event.preventDefault();
                            event.stopPropagation();
                          }
                        }}
                        className={`max-w-[82%] sm:max-w-[75%] ${
                          message.messageType === 'file'
                            ? 'p-0 bg-transparent rounded-none whitespace-normal'
                            : `rounded-2xl px-3 ${isOwn ? 'pt-2 pb-1' : 'py-2'} whitespace-pre-wrap break-words ${
                                isOwn
                                  ? 'w3d-chat-bubble-sent bg-blue-600 text-white rounded-br-md'
                                  : 'w3d-chat-bubble-received bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 rounded-bl-md'
                              }`
                        }`}
                      >
                        {message.messageType === 'voice' ? (
                          <VoiceMessageBubble
                            message={message}
                            isOwn={isOwn}
                            formattedTime={formatMessageTime(message.createdAt)}
                            fullTimestampLabel={formatMessageTimestampLabel(message.createdAt)}
                            coordinator={playbackCoordinatorRef.current}
                            resolvePlaybackUrl={onResolveVoiceUrl}
                            onRetryUpload={onRetryMediaMessage}
                            onDiscardFailedUpload={onDiscardFailedMediaMessage}
                          />
                        ) : message.messageType === 'video' ? (
                          <VideoMessageBubble
                            message={message}
                            isOwn={isOwn}
                            formattedTime={formatMessageTime(message.createdAt)}
                            fullTimestampLabel={formatMessageTimestampLabel(message.createdAt)}
                            coordinator={playbackCoordinatorRef.current}
                            resolvePlaybackUrl={onResolveVideoUrl}
                            onRetryUpload={onRetryMediaMessage}
                            onDiscardFailedUpload={onDiscardFailedMediaMessage}
                          />
                        ) : message.messageType === 'image' || message.messageType === 'file' ? (
                          <AttachmentMessageBubble
                            message={message}
                            isOwn={isOwn}
                            formattedTime={formatMessageTime(message.createdAt)}
                            fullTimestampLabel={formatMessageTimestampLabel(message.createdAt)}
                            resolveAttachmentUrl={onResolveAttachmentUrl}
                            onOpenLocalCopy={onOpenAttachmentLocalCopy}
                            onSaveToDevice={onSaveAttachmentToDevice}
                            onRetryUpload={onRetryMediaMessage}
                            onDiscardFailedUpload={onDiscardFailedMediaMessage}
                          />
                        ) : isOwn ? (
                          <>
                            <div className="text-[15px] leading-5 whitespace-pre-wrap break-words">
                              {message.body}
                            </div>
                            <div className="mt-1 flex items-center justify-end gap-1 whitespace-nowrap text-[10px] leading-none">
                              <time
                                dateTime={message.createdAt}
                                title={formatMessageTimestampLabel(message.createdAt)}
                                className="w3d-canvas-muted text-white/70"
                              >
                                {formatMessageTime(message.createdAt)}
                              </time>
                              {message.deliveryState && (
                                <span
                                  className={`inline-flex items-center ${message.deliveryState === 'read' ? 'w3d-accent-on-canvas text-blue-200' : 'text-white/70'}`}
                                  data-testid={`message-receipt-${message.id}`}
                                  aria-label={message.deliveryState === 'read' ? 'Read' : message.deliveryState === 'delivered' ? 'Delivered' : 'Sent'}
                                  title={message.deliveryState === 'read' ? 'Read' : message.deliveryState === 'delivered' ? 'Delivered' : 'Sent'}
                                >
                                  {message.deliveryState === 'sent' ? <Check className="w-3 h-3" /> : <CheckCheck className="w-3 h-3" />}
                                </span>
                              )}
                            </div>
                          </>
                        ) : (
                          <div className="text-[15px] leading-5 whitespace-pre-wrap break-words">
                            {message.body}
                            <span className="inline-flex relative top-[5px] ml-1.5 whitespace-nowrap align-baseline text-[10px] leading-none">
                              <time
                                dateTime={message.createdAt}
                                title={formatMessageTimestampLabel(message.createdAt)}
                                className="w3d-canvas-muted text-slate-400 dark:text-slate-500"
                              >
                                {formatMessageTime(message.createdAt)}
                              </time>
                            </span>
                          </div>
                        )}
                      </div>
                      {!isOptimistic && (
                        <MessageReactionCounters
                          messageId={message.id}
                          reactions={message.reactions}
                          isOwn={isOwn}
                          onToggleReaction={handleToggleReaction}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>

      <div className={`absolute ${isMapPopup ? 'bottom-2' : 'bottom-[calc(16px+env(safe-area-inset-bottom,0px))] md:bottom-2'} left-1 right-1 z-30 mx-1`}>
        {replyTarget && (
          <div className="w3d-card mb-2 px-3 py-2 rounded-2xl bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border border-blue-200 dark:border-blue-900 flex items-center gap-2">
            <Reply className="w3d-accent-icon w-4 h-4 text-blue-500 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="w3d-accent-link text-[10px] font-semibold text-blue-600 dark:text-blue-400">Replying to {replyTarget.senderId === currentUserId ? 'yourself' : peerTitle}</p>
              <p className="w3d-muted text-xs truncate text-slate-600 dark:text-slate-300">
                {replyTarget.messageType === 'voice'
                  ? `Voice message${replyTarget.mediaDurationMs ? ` (${formatVoiceDuration(replyTarget.mediaDurationMs)})` : ''}`
                  : replyTarget.messageType === 'video'
                    ? `Video message${replyTarget.mediaDurationMs ? ` (${formatVideoDuration(replyTarget.mediaDurationMs)})` : ''}`
                    : replyTarget.messageType === 'image'
                      ? 'Photo'
                      : replyTarget.messageType === 'file'
                        ? replyTarget.fileName || replyTarget.body || 'File'
                        : replyTarget.body}
              </p>
            </div>
            <button type="button" aria-label="Cancel reply" onClick={() => setReplyTarget(null)} className="w3d-btn-ghost p-1 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button>
          </div>
        )}
        {modeSwitchNotice && !isMediaBarActive && (
          <div
            role="status"
            data-testid="composer-mode-notice"
            className="w3d-card mb-1.5 mx-auto w-fit px-3 py-1 rounded-full bg-white/90 dark:bg-slate-900/90 backdrop-blur-xl border border-white/80 dark:border-white/10 text-[11px] font-medium text-slate-700 dark:text-slate-200 shadow-sm"
          >
            {modeSwitchNotice}
          </div>
        )}
        {!isVoiceBarActive && <VoiceComposerBar controller={voiceController} />}
        {!isVideoBarActive && <VideoComposerBar controller={videoController} />}
        <form onSubmit={(event) => void handleSubmit(event)} className="flex items-center gap-2">
          {canShowLocationShareButton && !isMapPopup && (
            <div ref={sharePopupContainerRef} className="relative shrink-0 flex flex-col items-center gap-0.5">
              {earthMode === 'normal_location_share' &&
                typeof document !== 'undefined' &&
                createPortal(
                  <div
                    ref={sharePopupOverlayRef}
                    role="dialog"
                    aria-label="Location sharing actions"
                    aria-hidden={!isSharePopupOpen}
                    onPointerDown={(event) => {
                      if (event.target === event.currentTarget) {
                        setIsSharePopupOpen(false);
                      }
                    }}
                    className={`w3d-modal-backdrop fixed inset-0 z-[100] overflow-hidden transition-opacity duration-300 ${
                      isSharePopupOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
                    }`}
                    data-testid="location-share-popup"
                  >
                    <div
                      className="absolute left-1/2 top-1/2 flex flex-col items-center"
                      style={{
                        transform: `translate(-50%, -50%) translate3d(${isSharePopupOpen ? 0 : earthOrigin.x - window.innerWidth / 2}px, ${isSharePopupOpen ? 0 : earthOrigin.y - window.innerHeight / 2}px, 0) scale(${isSharePopupOpen ? 1 : 0.08})`,
                        transformOrigin: 'center center',
                        transition: 'transform 850ms cubic-bezier(0.18, 0.82, 0.22, 1)',
                      }}
                    >
                      <div className="relative flex items-center justify-center w-[min(78vw,50dvh)] h-[min(78vw,50dvh)]">
                        <div className="absolute inset-[8%] rounded-full bg-sky-400/25 dark:bg-sky-500/25 blur-3xl" />
                        <span
                          aria-hidden="true"
                          className="relative select-none leading-none text-[min(68vw,50dvh)] drop-shadow-[0_20px_42px_rgba(5,20,45,0.38)]"
                        >
                          🌎
                        </span>
                      </div>

                      <div
                        className={`w3d-card w-[min(82vw,320px)] mt-3 rounded-2xl bg-white/75 dark:bg-slate-950/75 backdrop-blur-2xl border border-white/80 dark:border-white/10 shadow-[0_8px_30px_rgba(15,23,42,0.18)] px-3.5 py-3 space-y-2 transition-all duration-500 delay-200 ${
                          isSharePopupOpen ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-3'
                        }`}
                      >
                        <div className="flex items-center justify-center">
                          <span className="text-xs font-semibold text-slate-900 dark:text-white">
                            Location sharing
                          </span>
                        </div>

                        {shareView.kind === 'active' ? (
                          <p className="w3d-success-text text-xs text-center text-emerald-700 dark:text-emerald-300">
                            Live location sharing is currently active with {peerTitle}.
                          </p>
                        ) : shareView.kind === 'pending_outgoing' ? (
                          <>
                            <p className="w3d-warning-text text-xs text-center text-amber-700 dark:text-amber-300">
                              Your location-sharing request is waiting for {peerTitle}.
                            </p>
                            <button
                              type="button"
                              disabled={isSubmittingLocationShare || !onEndLocationShare}
                              onClick={() => void handleCancelLocationShareRequest()}
                              tabIndex={isSharePopupOpen ? 0 : -1}
                              className="w3d-btn-danger w-full min-h-[42px] px-3 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors shadow-lg shadow-rose-600/20"
                              data-testid="location-share-cancel-btn"
                            >
                              {isSubmittingLocationShare ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  <span>Cancelling…</span>
                                </>
                              ) : (
                                <>
                                  <X className="w-3.5 h-3.5" />
                                  <span>Cancel Location Request</span>
                                </>
                              )}
                            </button>
                          </>
                        ) : shareView.kind === 'pending_incoming' ? (
                          <p className="w3d-accent-link text-xs text-center text-blue-700 dark:text-blue-300">
                            Respond to the incoming request above to accept or decline.
                          </p>
                        ) : (
                          <>
                            <p className="w3d-muted text-[11px] leading-relaxed text-center text-slate-600 dark:text-slate-300">
                              Ask {peerTitle} to start an opt-in live location session.
                            </p>
                            <button
                              type="button"
                              disabled={isSubmittingLocationShare || !onRequestLocationShare}
                              onClick={() => void handleRequestLocationShare()}
                              tabIndex={isSharePopupOpen ? 0 : -1}
                              className="w3d-btn-primary w-full min-h-[42px] px-3 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors shadow-lg shadow-blue-600/20"
                              data-testid="location-share-request-btn"
                            >
                              {isSubmittingLocationShare ? (
                                <>
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  <span>Requesting…</span>
                                </>
                              ) : (
                                <>
                                  <MapPin className="w-3.5 h-3.5" />
                                  <span>Request Location</span>
                                </>
                              )}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>,
                  document.body
                )}

              <button
                ref={earthTriggerRef}
                type="button"
                onClick={() => {
                  if (earthMode === 'family_direct_map' && conversation) {
                    setIsSharePopupOpen(false);
                    onOpenFamilyMap?.(conversation.peerUserId);
                    return;
                  }
                  if (shareView.kind === 'active' && activeLocationSession) {
                    setIsSharePopupOpen(false);
                    openSharedMap();
                    return;
                  }
                  if (isSharePopupOpen) {
                    setIsSharePopupOpen(false);
                    return;
                  }
                  const rect = earthTriggerRef.current?.getBoundingClientRect();
                  if (rect) setEarthOrigin({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
                  setIsSharePopupOpen(true);
                }}
                aria-label={earthMode === 'family_direct_map' ? 'Open Family live map' : 'Location sharing'}
                aria-expanded={earthMode === 'family_direct_map' ? undefined : isSharePopupOpen}
                title={earthMode === 'family_direct_map' ? 'Open Family live map' : 'Location sharing'}
                className={`w3d-btn-pill w-10 h-10 rounded-full border flex items-center justify-center transition-all duration-300 active:scale-90 shrink-0 ${
                  earthMode === 'family_direct_map'
                    ? 'w3d-pill-active bg-blue-50 dark:bg-blue-950/60 border-blue-200 dark:border-blue-800'
                    : shareView.kind === 'active'
                      ? 'w3d-pill-active bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800'
                      : shareView.kind === 'pending_outgoing' || shareView.kind === 'pending_incoming'
                        ? 'w3d-pill-pending bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800'
                        : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
                data-testid="location-share-trigger-btn"
              >
                <span className={`text-[36px] leading-none transition-transform duration-300 ${earthMode === 'normal_location_share' && shareView.kind === 'active' ? 'animate-pulse' : ''}`} aria-hidden="true">🌎</span>
              </button>
              {earthMode === 'family_direct_map' ? (
                <span className="w3d-badge-accent inline-flex items-center gap-1 text-[10px] font-semibold leading-none text-blue-700 dark:text-blue-300 whitespace-nowrap" data-testid="family-direct-map-hint">
                  Family map
                </span>
              ) : (
                shareView.kind === 'active' && (
                  <span className="w3d-badge-success inline-flex items-center gap-1 text-xs font-semibold leading-none text-emerald-700 dark:text-emerald-300 whitespace-nowrap" data-testid="view-shared-map-hint">
                    View map
                    <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                  </span>
                )
              )}
            </div>
          )}

          <div className="min-w-0 flex-1 flex items-end gap-2">
            {isVoiceBarActive ? (
              <div className="min-w-0 flex-1">
                <VoiceComposerBar controller={voiceController} />
              </div>
            ) : isVideoBarActive ? (
              <div className="min-w-0 flex-1">
                <VideoComposerBar controller={videoController} />
              </div>
            ) : (
              <div className="min-w-0 flex-1 relative">
                <label htmlFor={isMapPopup ? `${inputId}-map-popup` : inputId} className="sr-only">
                  Message
                </label>
                <input
                  ref={messageInputRef}
                  id={isMapPopup ? `${inputId}-map-popup` : inputId}
                  type="text"
                  value={draft}
                  maxLength={MESSAGE_MAX_LENGTH}
                  disabled={!canCompose}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder={
                    !conversation
                      ? 'Select a conversation to send a message'
                      : !isAuthorizedConnection
                        ? 'Sending is disabled because you are no longer friends'
                        : `Message @${conversation.peerUsername}`
                  }
                  autoComplete="off"
                  className="w3d-input w-full min-w-0 min-h-[42px] pl-4 pr-4 rounded-full bg-white/75 dark:bg-slate-900/75 backdrop-blur-xl border border-white/80 dark:border-white/10 shadow-sm text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30 disabled:opacity-60 disabled:cursor-not-allowed"
                />
              </div>
            )}
            {onSendAttachmentMessages && !isVoiceBarActive && !isVideoBarActive && (
              <button
                type="button"
                disabled={!canCompose || isSending}
                onClick={() => setIsAttachmentSheetOpen(true)}
                aria-label="Attach files"
                title="Attach photo, video, or file"
                data-testid="composer-attach-btn"
                className="w3d-btn-ghost w-10 h-10 -ml-1 -mr-1 rounded-full flex items-center justify-center shrink-0 text-slate-500 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700/70 hover:text-slate-800 dark:hover:text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                <span className="text-[24px] leading-none" aria-hidden="true">📂</span>
              </button>
            )}
            {!isMediaBarActive && composerActionMode === 'send' ? (
              <button
                type="submit"
                onPointerDown={(event) => event.preventDefault()}
                disabled={!canSubmit}
                aria-label="Send message"
                data-testid="composer-send-btn"
                className="w3d-btn-primary w-10 h-10 rounded-full bg-blue-600 hover:bg-blue-700 disabled:opacity-100 disabled:cursor-not-allowed text-white flex items-center justify-center transition-colors shrink-0 shadow-sm"
              >
                <Send className="w-4 h-4" />
              </button>
            ) : (
              <button
                type="button"
                disabled={
                  !canCompose ||
                  isSending ||
                  (composerMediaMode === 'voice'
                    ? !onSendVoiceMessage && !onSendVideoMessage
                    : !onSendVideoMessage && !onSendVoiceMessage)
                }
                onPointerDown={handleSharedMediaPointerDown}
                onPointerMove={handleSharedMediaPointerMove}
                onPointerUp={handleSharedMediaPointerUp}
                onPointerCancel={handleSharedMediaPointerCancel}
                onKeyDown={handleSharedMediaKeyDown}
                onClick={() => {
                  if (suppressNextMediaClickRef.current) {
                    suppressNextMediaClickRef.current = false;
                    return;
                  }
                  if (voiceController.phase === 'recording_locked') {
                    void voiceController.sendActiveRecording();
                  } else if (videoController.phase === 'recording_locked') {
                    void videoController.sendActiveRecording();
                  }
                }}
                aria-label={
                  isVoiceRecording || isVideoRecording
                    ? isVoiceRecording ? 'Send voice message' : 'Send video message'
                    : isVoiceBarActive
                      ? 'Voice recording in progress'
                      : isVideoBarActive
                        ? 'Video recording in progress'
                        : composerMediaMode === 'video'
                          ? 'Video mode · Tap to switch to voice, hold to record video message'
                          : 'Voice mode · Tap to switch to video, hold to record voice message'
                }
                title={
                  isVoiceRecording || isVideoRecording
                    ? isVoiceRecording ? 'Send voice message' : 'Send video message'
                    : isMediaBarActive
                      ? 'Recording in progress'
                      : composerMediaMode === 'video'
                        ? 'Hold to record video · Tap to switch to voice · Swipe left to cancel · Swipe up to lock'
                        : 'Hold to record voice · Tap to switch to video · Swipe left to cancel · Swipe up to lock'
                }
                data-testid={
                  isVoiceRecording || isVideoRecording
                    ? 'composer-media-send-btn'
                    : composerMediaMode === 'video' ? 'composer-video-btn' : 'composer-mic-btn'
                }
                data-composer-mode={composerMediaMode}
                className={`w3d-btn-primary touch-none select-none relative w-10 h-10 rounded-full flex items-center justify-center transition-colors shrink-0 shadow-sm ${
                  isMediaBarActive && !(isVoiceRecording || isVideoRecording)
                    ? 'bg-rose-600 text-white ring-2 ring-rose-300/70 dark:ring-rose-900'
                    : isVoiceRecording || isVideoRecording
                      ? 'bg-blue-600 hover:bg-blue-700 text-white'
                      : composerMediaMode === 'video'
                      ? 'bg-indigo-600 hover:bg-indigo-700 text-white ring-2 ring-indigo-300/60 dark:ring-indigo-800/70'
                      : 'bg-blue-600 hover:bg-blue-700 text-white'
                } disabled:opacity-60 disabled:cursor-not-allowed`}
              >
                {isVoiceRecording || isVideoRecording ? (
                  <Send className="w-4 h-4" />
                ) : composerMediaMode === 'video' ? (
                  <Video className="w-4 h-4" />
                ) : (
                  <Mic className="w-4 h-4" />
                )}
              </button>
            )}
          </div>
        </form>
      </div>
    </section>
  );

  const sharedMapOverlay = isSharedMapOpen && activeLocationSession ? (
    <Suspense fallback={null}>
      <SharedLocationMap
        renderChatContent={(onClose) => renderConversationPanel(true, onClose)}
        onChatPopupOpenChange={setIsMapChatPopupOpen}
        theme={theme}
        currentUserId={currentUserId ?? ''}
        session={activeLocationSession}
        locations={sharedLocation.locations}
        isLoading={sharedLocation.isLoading}
        isPublishing={sharedLocation.isPublishing}
        permissionStatus={sharedLocation.permissionStatus}
        error={locationShareError ?? sharedLocation.error}
        diagnostics={sharedLocation.diagnostics}
        isEnding={isSubmittingLocationShare}
        onEndLocationShare={onEndLocationShare}
        pauseStates={sharedLocation.pauseStates}
        isOwnLocationPaused={sharedLocation.isOwnLocationPaused}
        onSetLocationPaused={sharedLocation.setLocationPaused}
        messages={messages}
        isSending={isSending}
        onSendMessage={onSendMessage}
        onDeleteMessage={onDeleteMessage}
        currentConversationId={conversationId ?? ''}
        onBack={closeSharedMap}
      />
    </Suspense>
  ) : null;

  const confirmDialog = (
    <ConfirmDialog
      open={pendingConfirm !== null}
      title={
        pendingConfirm?.kind === 'end_location_share'
          ? 'End live location sharing?'
          : pendingConfirm?.kind === 'delete_conversation'
            ? pendingConfirm.forBoth
              ? 'Delete chat for both?'
              : 'Delete chat for you?'
            : pendingConfirm?.kind === 'remove_friend'
              ? 'Remove friend?'
              : pendingConfirm?.kind === 'delete_message' && pendingConfirm.forBoth
                ? 'Delete message for both?'
                : 'Delete message for you?'
      }
      description={
        pendingConfirm?.kind === 'end_location_share'
          ? isFamilyMember
            ? `Stop sharing your live location with ${pendingConfirm.peerLabel}? Coordinates from this chat session will be cleared immediately. Family membership and Family chat stay active.`
            : `Stop sharing your live location with ${pendingConfirm.peerLabel}? Coordinates from this session will be cleared immediately.`
          : pendingConfirm?.kind === 'delete_conversation'
            ? pendingConfirm.forBoth
              ? 'Permanently delete this entire conversation for both accounts? This cannot be undone.'
              : 'Delete this conversation for you? The other person will keep their chat.'
            : pendingConfirm?.kind === 'remove_friend'
              ? `Remove @${pendingConfirm.peerUsername} from your friends? Existing messages stay readable.`
              : pendingConfirm?.kind === 'delete_message' && pendingConfirm.forBoth
                ? 'Permanently delete this message for both accounts? This cannot be undone.'
                : 'Delete this message for you only?'
      }
      confirmLabel={
        pendingConfirm?.kind === 'end_location_share'
          ? 'End Sharing'
          : pendingConfirm?.kind === 'remove_friend'
            ? 'Remove friend'
            : pendingConfirm?.kind === 'delete_conversation' && pendingConfirm.forBoth
              ? 'Delete for both'
              : pendingConfirm?.kind === 'delete_message' && pendingConfirm.forBoth
                ? 'Delete for both'
                : 'Delete'
      }
      destructive={
        pendingConfirm?.kind === 'end_location_share' ||
        pendingConfirm?.kind === 'remove_friend' ||
        pendingConfirm?.kind === 'delete_conversation' ||
        (pendingConfirm?.kind === 'delete_message' && pendingConfirm.forBoth)
      }
      onCancel={() => setPendingConfirm(null)}
      onConfirm={() => {
        const action = pendingConfirm;
        setPendingConfirm(null);
        if (!action) return;
        if (action.kind === 'end_location_share') {
          void handleEndLocationShareSession(action.sessionId, action.peerLabel);
        } else if (action.kind === 'delete_conversation') {
          void handleDeleteConversation(action.forBoth);
        } else if (action.kind === 'remove_friend') {
          void onRemoveFriend?.(action.peerUserId, action.peerUsername);
        } else if (action.kind === 'delete_message') {
          void onDeleteMessage?.(action.messageId, action.forBoth);
        }
      }}
    />
  );

  const attachmentOverlays = (
    <>
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        onChange={handleFileInputChange}
        className="hidden"
        aria-hidden="true"
        data-testid="attachment-gallery-input"
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleFileInputChange}
        className="hidden"
        aria-hidden="true"
        data-testid="attachment-camera-input"
      />
      <input
        ref={filesInputRef}
        type="file"
        multiple
        onChange={handleFileInputChange}
        className="hidden"
        aria-hidden="true"
        data-testid="attachment-files-input"
      />
      <AttachmentPickerSheet
        open={isAttachmentSheetOpen}
        busy={isPickingAttachment}
        onClose={() => setIsAttachmentSheetOpen(false)}
        onSelectGallery={() => void handleSelectGallery()}
        onSelectCamera={() => void handleSelectCamera()}
        onSelectFiles={() => void handleSelectFiles()}
      />
      <AttachmentPreviewModal
        open={isAttachmentPreviewOpen}
        items={pendingAttachments}
        rejectedReasons={attachmentWarnings}
        isSubmitting={isSendingAttachments}
        onRemoveItem={handleRemovePreviewItem}
        onAddMore={() => setIsAttachmentSheetOpen(true)}
        onCancel={handleCancelAttachmentPreview}
        onSend={() => void handleSendPendingAttachments()}
      />
    </>
  );

  if (onPopupClose) return <>{renderConversationPanel(true, onPopupClose)}{sharedMapOverlay}{confirmDialog}{attachmentOverlays}</>;
  if (!onBack) return <>{renderConversationPanel(false)}{sharedMapOverlay}{confirmDialog}{attachmentOverlays}</>;

  return (
    <>
      <div
        className="w3d-screen h-full w-full overflow-y-auto bg-slate-200 dark:bg-slate-950"
        data-testid="conversation-screen"
      >
        <div className="max-w-4xl mx-auto px-2.5 sm:px-6 pt-[10mm] md:pt-4 pb-3 h-full">
          {renderConversationPanel(false)}
        </div>
      </div>
      {sharedMapOverlay}
      {confirmDialog}
      {attachmentOverlays}
    </>
  );
};
