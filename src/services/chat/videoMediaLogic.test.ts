import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../supabase/database.types';
import { listConversations, listMessages } from './chatService';
import {
  buildVideoMediaPath,
  classifyVideoHoldDragGesture,
  formatVideoDuration,
  inferExtensionFromVideoMime,
  isShortModeToggleTap,
  normalizeVideoMimeType,
  toggleComposerMediaMode,
  validateVideoHeaderBytes,
  validateVideoRecordingPayload,
  VIDEO_MAX_DURATION_MS,
  VIDEO_MAX_SIZE_BYTES,
  VideoSignedUrlCache,
} from './videoMediaLogic';
import {
  deleteVideoMediaObject,
  resolveVideoPlaybackUrl,
  uploadAndSendVideoMessage,
} from './videoMessageService';

test('video MIME normalization, extension inference, path builder, and duration formatter work accurately', () => {
  assert.equal(normalizeVideoMimeType('video/mp4; codecs="avc1.42E01E"'), 'video/mp4');
  assert.equal(normalizeVideoMimeType('video/webm;codecs=vp9,opus'), 'video/webm');
  assert.equal(normalizeVideoMimeType('video/quicktime'), 'video/quicktime');
  assert.equal(normalizeVideoMimeType('audio/mp4'), null);

  assert.equal(inferExtensionFromVideoMime('video/mp4'), 'mp4');
  assert.equal(inferExtensionFromVideoMime('video/webm'), 'webm');
  assert.equal(inferExtensionFromVideoMime('video/quicktime'), 'mov');

  assert.equal(
    buildVideoMediaPath('conv-1', 'user-1', 'rec-1', 'mp4'),
    'conv-1/user-1/rec-1.mp4'
  );
  assert.equal(formatVideoDuration(0), '0:00');
  assert.equal(formatVideoDuration(12400), '0:12');
  assert.equal(formatVideoDuration(75000), '1:15');
});

test('validateVideoHeaderBytes checks MP4/MOV ftyp and WebM EBML container signatures', () => {
  const validMp4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const validWebm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
  const fakeBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00]);

  assert.equal(validateVideoHeaderBytes(validMp4, 'video/mp4'), true);
  assert.equal(validateVideoHeaderBytes(validMp4, 'video/quicktime'), true);
  assert.equal(validateVideoHeaderBytes(validWebm, 'video/webm'), true);
  assert.equal(validateVideoHeaderBytes(fakeBytes, 'video/mp4'), false);
  assert.equal(validateVideoHeaderBytes(fakeBytes, 'video/webm'), false);
});

test('validateVideoRecordingPayload enforces duration and 25 MB size limits', () => {
  assert.equal(
    validateVideoRecordingPayload({ mimeType: 'video/mp4', durationMs: 300, sizeBytes: 1024 }).valid,
    false
  );
  assert.equal(
    validateVideoRecordingPayload({ mimeType: 'video/mp4', durationMs: VIDEO_MAX_DURATION_MS + 1, sizeBytes: 1024 }).valid,
    false
  );
  assert.equal(
    validateVideoRecordingPayload({ mimeType: 'video/mp4', durationMs: 4000, sizeBytes: VIDEO_MAX_SIZE_BYTES + 1 }).valid,
    false
  );
  assert.equal(
    validateVideoRecordingPayload({ mimeType: 'video/webm', durationMs: 4000, sizeBytes: 102400 }).valid,
    true
  );
});

test('mode toggle and tap/hold/drag gesture classifiers behave predictably', () => {
  assert.equal(toggleComposerMediaMode('voice'), 'video');
  assert.equal(toggleComposerMediaMode('video'), 'voice');

  assert.equal(isShortModeToggleTap(120, 4), true);
  assert.equal(isShortModeToggleTap(250, 2), false);
  assert.equal(isShortModeToggleTap(90, 20), false);

  assert.equal(classifyVideoHoldDragGesture(0, 0), 'hold');
  assert.equal(classifyVideoHoldDragGesture(-80, -10), 'cancel');
  assert.equal(classifyVideoHoldDragGesture(-10, -75), 'lock');
});

test('listConversations and listMessages map video metadata cleanly', async () => {
  const client = {
    rpc: async (fn: string) => {
      if (fn === 'list_conversations_v2') {
        return {
          data: [
            {
              conversation_id: 'conv-1',
              peer_user_id: 'user-2',
              peer_username: 'bob',
              peer_display_name: 'Bob',
              is_friend: true,
              last_message_id: 'vid-1',
              last_message_sender_id: 'user-2',
              last_message_body: 'Video message',
              last_message_created_at: '2026-12-07T10:00:00.000Z',
              last_read_at: null,
              unread_count: 1,
              created_at: '2026-12-07T09:00:00.000Z',
              last_message_type: 'video',
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (fn === 'list_messages_v2') {
        return {
          data: [
            {
              id: 'vid-1',
              conversation_id: 'conv-1',
              sender_id: 'user-2',
              body: 'Video message',
              created_at: '2026-12-07T10:00:00.000Z',
              reply_to_message_id: null,
              reply_body: null,
              reply_sender_id: null,
              delivery_state: null,
              message_type: 'video',
              media_path: 'conv-1/user-2/11111111-1111-4111-8111-111111111111.mp4',
              media_mime_type: 'video/mp4',
              media_duration_ms: 6800,
              media_size_bytes: 512000,
              media_waveform: null,
            },
          ],
          error: null,
          status: 200,
        };
      }
      throw new Error(`Unexpected RPC ${fn}`);
    },
  } as unknown as SupabaseClient<Database>;

  const convs = await listConversations(client);
  assert.equal(convs[0].lastMessageType, 'video');

  const page = await listMessages(client, 'conv-1');
  assert.equal(page.messages[0].messageType, 'video');
  assert.equal(page.messages[0].mediaDurationMs, 6800);
  assert.equal(page.messages[0].mediaWaveform, null);
});

test('uploadAndSendVideoMessage uploads to private video bucket, commits RPC, reuses mediaPath on retry, and cleans up on delete', async () => {
  const validMp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const recording = {
    recordingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    blob: new Blob([validMp4Bytes], { type: 'video/mp4' }),
    mimeType: 'video/mp4' as const,
    extension: 'mp4' as const,
    durationMs: 4500,
    sizeBytes: validMp4Bytes.byteLength,
    facingMode: 'user' as const,
  };

  let uploadCalls = 0;
  let rpcAttempts = 0;
  let signedUrlCalls = 0;
  const uploadedPaths: string[] = [];
  const removedPaths: string[] = [];

  const mockClient = {
    storage: {
      from: (bucket: string) => {
        assert.equal(bucket, 'chat-video-messages');
        return {
          upload: async (path: string) => {
            uploadCalls += 1;
            uploadedPaths.push(path);
            if (uploadCalls === 2) {
              return { data: null, error: { statusCode: '409', message: 'The resource already exists' } };
            }
            return { data: { path }, error: null };
          },
          createSignedUrl: async (path: string, ttl: number) => {
            signedUrlCalls += 1;
            assert.equal(ttl, 120);
            return { data: { signedUrl: `https://storage.local/video/${path}?v=${signedUrlCalls}` }, error: null };
          },
          remove: async (paths: string[]) => {
            removedPaths.push(...paths);
            return { data: [], error: null };
          },
        };
      },
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      assert.equal(fn, 'send_video_message');
      rpcAttempts += 1;
      if (rpcAttempts === 1) {
        return { data: null, error: { code: '500', message: 'temporary outage' }, status: 500 };
      }
      return {
        data: [
          {
            id: 'video-msg-1',
            conversation_id: args.p_conversation_id,
            sender_id: 'user-1',
            body: 'Video message',
            created_at: '2026-12-07T10:05:00.000Z',
            reply_to_message_id: null,
            reply_body: null,
            reply_sender_id: null,
            message_type: 'video',
            media_path: args.p_media_path,
            media_mime_type: args.p_media_mime_type,
            media_duration_ms: args.p_media_duration_ms,
            media_size_bytes: args.p_media_size_bytes,
            media_waveform: null,
          },
        ],
        error: null,
        status: 200,
      };
    },
  } as unknown as SupabaseClient<Database>;

  let capturedMediaPath: string | undefined;
  try {
    await uploadAndSendVideoMessage({
      client: mockClient,
      conversationId: 'conv-1',
      senderId: 'user-1',
      recording,
    });
    assert.fail('Expected initial RPC failure to reject');
  } catch (err) {
    capturedMediaPath = (err as { mediaPath?: string }).mediaPath;
  }

  assert.equal(capturedMediaPath, 'conv-1/user-1/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.mp4');

  const progressValues: number[] = [];
  const retryResult = await uploadAndSendVideoMessage({
    client: mockClient,
    conversationId: 'conv-1',
    senderId: 'user-1',
    recording,
    existingMediaPath: capturedMediaPath,
    onProgress: (pct) => progressValues.push(pct),
  });

  assert.equal(retryResult.mediaPath, capturedMediaPath);
  assert.equal(retryResult.message.messageType, 'video');
  assert.equal(retryResult.message.body, 'Video message');
  assert.deepEqual(uploadedPaths, [capturedMediaPath, capturedMediaPath]);
  assert.equal(progressValues[progressValues.length - 1], 100);

  const cache = new VideoSignedUrlCache();
  const url1 = await resolveVideoPlaybackUrl({ client: mockClient, mediaPath: capturedMediaPath!, cache });
  const url2 = await resolveVideoPlaybackUrl({ client: mockClient, mediaPath: capturedMediaPath!, cache });
  assert.equal(url1, url2);
  assert.equal(signedUrlCalls, 1);

  const refreshed = await resolveVideoPlaybackUrl({
    client: mockClient,
    mediaPath: capturedMediaPath!,
    cache,
    forceRefresh: true,
  });
  assert.notEqual(refreshed, url1);
  assert.equal(signedUrlCalls, 2);

  await deleteVideoMediaObject(mockClient, capturedMediaPath!);
  assert.deepEqual(removedPaths, [capturedMediaPath]);
});
