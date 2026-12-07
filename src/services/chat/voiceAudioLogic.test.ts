import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildVoiceMediaPath,
  classifyHoldDragGesture,
  downsampleWaveform,
  extensionFromAudioMimeType,
  formatVoiceDuration,
  getComposerActionMode,
  getNextPlaybackRate,
  normalizeAllowedAudioMimeType,
  parseWaveformArray,
  shouldConvertHoldReleaseToLockedTap,
  validateAudioBinaryHeader,
  validateCapturedVoiceRecording,
  VOICE_CANCEL_DRAG_PX,
  VOICE_LOCK_DRAG_PX,
  VOICE_MAX_DURATION_MS,
  VOICE_MAX_SIZE_BYTES,
  VoicePlaybackCoordinator,
  VoiceSignedUrlCache,
} from './voiceAudioLogic';

test('getComposerActionMode switches between mic and send based on non-whitespace text', () => {
  assert.equal(getComposerActionMode(''), 'mic');
  assert.equal(getComposerActionMode('   '), 'mic');
  assert.equal(getComposerActionMode('\n\t \r'), 'mic');
  assert.equal(getComposerActionMode('a'), 'send');
  assert.equal(getComposerActionMode('  hello world  '), 'send');
  assert.equal(getComposerActionMode('😀'), 'send');
});

test('MIME normalization, extension mapping, and magic-byte validation protect audio integrity', () => {
  assert.equal(normalizeAllowedAudioMimeType('audio/webm;codecs=opus'), 'audio/webm');
  assert.equal(normalizeAllowedAudioMimeType('AUDIO/MP4; codecs=mp4a.40.2'), 'audio/mp4');
  assert.equal(normalizeAllowedAudioMimeType('video/mp4'), null);

  assert.equal(extensionFromAudioMimeType('audio/mp4;codecs=mp4a.40.2'), 'm4a');
  assert.equal(extensionFromAudioMimeType('audio/webm;codecs=opus'), 'webm');
  assert.equal(extensionFromAudioMimeType('audio/ogg;codecs=opus'), 'ogg');
  assert.equal(extensionFromAudioMimeType('audio/aac'), 'aac');
  assert.equal(extensionFromAudioMimeType('image/png'), null);

  // Valid MP4/M4A ftyp header
  const mp4Header = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
  assert.equal(validateAudioBinaryHeader(mp4Header, 'audio/mp4'), true);

  // Valid WebM EBML header
  const webmHeader = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
  assert.equal(validateAudioBinaryHeader(webmHeader, 'audio/webm'), true);

  // Valid OGG header
  const oggHeader = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
  assert.equal(validateAudioBinaryHeader(oggHeader, 'audio/ogg'), true);

  // Valid AAC ADTS header
  const aacHeader = new Uint8Array([0xff, 0xf1, 0x50, 0x80]);
  assert.equal(validateAudioBinaryHeader(aacHeader, 'audio/aac'), true);

  // Reject HTML / arbitrary bytes pretending to be audio
  const fakeHeader = new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20]);
  assert.equal(validateAudioBinaryHeader(fakeHeader, 'audio/mp4'), false);
  assert.equal(validateAudioBinaryHeader(fakeHeader, 'audio/webm'), false);
});

test('validateCapturedVoiceRecording enforces duration, size, MIME, and container header bounds', () => {
  const validMp4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
  assert.equal(
    validateCapturedVoiceRecording({
      mimeType: 'audio/mp4',
      durationMs: 2500,
      sizeBytes: 12000,
      headerBytes: validMp4,
    }).valid,
    true
  );

  assert.equal(
    validateCapturedVoiceRecording({
      mimeType: 'audio/mp4',
      durationMs: 120,
      sizeBytes: 2048,
      headerBytes: validMp4,
    }).valid,
    false
  );

  assert.equal(
    validateCapturedVoiceRecording({
      mimeType: 'audio/mp4',
      durationMs: VOICE_MAX_DURATION_MS + 1,
      sizeBytes: 2048,
      headerBytes: validMp4,
    }).valid,
    false
  );

  assert.equal(
    validateCapturedVoiceRecording({
      mimeType: 'audio/mp4',
      durationMs: 5000,
      sizeBytes: VOICE_MAX_SIZE_BYTES + 1,
      headerBytes: validMp4,
    }).valid,
    false
  );

  assert.equal(
    validateCapturedVoiceRecording({
      mimeType: 'text/plain',
      durationMs: 5000,
      sizeBytes: 2048,
    }).valid,
    false
  );
});

test('buildVoiceMediaPath, formatVoiceDuration, and waveform helpers format deterministically', () => {
  assert.equal(
    buildVoiceMediaPath('conv-1', 'user-2', 'msg-uuid', 'm4a'),
    'conv-1/user-2/msg-uuid.m4a'
  );
  assert.equal(formatVoiceDuration(0), '0:00');
  assert.equal(formatVoiceDuration(4900), '0:05');
  assert.equal(formatVoiceDuration(65000), '1:05');

  const bars = downsampleWaveform([0.05, 0.4, 0.9, 0.2, 0.8, 0.3], 4);
  assert.equal(bars.length, 4);
  assert.ok(bars.every((n) => n >= 0.12 && n <= 1));

  assert.deepEqual(parseWaveformArray([0.02, 0.5, 1.4]), [0.12, 0.5, 1]);
  assert.equal(parseWaveformArray([]), null);
  assert.equal(parseWaveformArray('not-an-array'), null);
});

test('hold drag gesture classification and tap-to-lock threshold behave accurately', () => {
  assert.equal(classifyHoldDragGesture(-VOICE_CANCEL_DRAG_PX, 0), 'cancel');
  assert.equal(classifyHoldDragGesture(0, -VOICE_LOCK_DRAG_PX), 'lock');
  assert.equal(classifyHoldDragGesture(-20, -10), 'none');

  assert.equal(shouldConvertHoldReleaseToLockedTap(140, 6), true);
  assert.equal(shouldConvertHoldReleaseToLockedTap(500, 4), false);
  assert.equal(shouldConvertHoldReleaseToLockedTap(140, 30), false);
});

test('getNextPlaybackRate, VoiceSignedUrlCache, and VoicePlaybackCoordinator behave reliably', () => {
  assert.equal(getNextPlaybackRate(1), 1.5);
  assert.equal(getNextPlaybackRate(1.5), 2);
  assert.equal(getNextPlaybackRate(2), 1);

  const cache = new VoiceSignedUrlCache();
  cache.set('c/u/1.m4a', 'https://signed.example/1', 120, 1_000);
  assert.equal(cache.getValid('c/u/1.m4a', 50_000), 'https://signed.example/1');
  // Within 15s expiry safety window -> invalidated
  assert.equal(cache.getValid('c/u/1.m4a', 110_000), null);

  const coordinator = new VoicePlaybackCoordinator();
  const stopped: string[] = [];
  coordinator.activate('msg-1', () => stopped.push('msg-1'));
  assert.equal(coordinator.getActiveId(), 'msg-1');
  coordinator.activate('msg-2', () => stopped.push('msg-2'));
  assert.deepEqual(stopped, ['msg-1']);
  assert.equal(coordinator.getActiveId(), 'msg-2');
  coordinator.stopAll();
  assert.deepEqual(stopped, ['msg-1', 'msg-2']);
  assert.equal(coordinator.getActiveId(), null);
});
