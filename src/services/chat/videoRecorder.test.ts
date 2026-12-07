import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyAndroidPermissionFailure,
  classifyVideoCaptureFailure,
} from './videoRecorder';

test('classifyAndroidPermissionFailure distinguishes denied, permanently_denied, camera vs microphone, and missing hardware', () => {
  const deniedCamera = classifyAndroidPermissionFailure({
    granted: false,
    state: 'denied',
    hasCamera: true,
    hasFrontCamera: true,
    hasRearCamera: false,
    hasMicrophone: true,
    cameraGranted: false,
    microphoneGranted: true,
  });
  assert.equal(deniedCamera.code, 'ANDROID_PERMISSION_DENIED');
  assert.equal(deniedCamera.state, 'denied');
  assert.ok(deniedCamera.message.startsWith('Camera permission was denied'));

  const permDeniedMic = classifyAndroidPermissionFailure({
    granted: false,
    state: 'permanently_denied',
    hasCamera: true,
    hasFrontCamera: true,
    hasRearCamera: false,
    hasMicrophone: true,
    cameraGranted: true,
    microphoneGranted: false,
  });
  assert.equal(permDeniedMic.code, 'ANDROID_PERMISSION_DENIED');
  assert.equal(permDeniedMic.state, 'permanently_denied');
  assert.ok(permDeniedMic.message.includes('Microphone access is turned off'));

  const permDeniedBoth = classifyAndroidPermissionFailure({
    granted: false,
    state: 'permanently_denied',
    hasCamera: true,
    hasFrontCamera: true,
    hasRearCamera: false,
    hasMicrophone: true,
    cameraGranted: false,
    microphoneGranted: false,
  });
  assert.equal(permDeniedBoth.code, 'ANDROID_PERMISSION_DENIED');
  assert.ok(permDeniedBoth.message.includes('Camera and microphone'));

  const missingCamera = classifyAndroidPermissionFailure({
    granted: false,
    state: 'unsupported',
    hasCamera: false,
    hasFrontCamera: false,
    hasRearCamera: false,
    hasMicrophone: true,
  });
  assert.equal(missingCamera.code, 'CAMERA_UNAVAILABLE');
  assert.equal(missingCamera.state, 'unsupported');

  const missingMic = classifyAndroidPermissionFailure({
    granted: false,
    state: 'unsupported',
    hasCamera: true,
    hasFrontCamera: true,
    hasRearCamera: false,
    hasMicrophone: false,
  });
  assert.equal(missingMic.code, 'MICROPHONE_UNAVAILABLE');
  assert.equal(missingMic.state, 'unsupported');

  const unsupported = classifyAndroidPermissionFailure({
    granted: false,
    state: 'unsupported',
    hasCamera: true,
    hasFrontCamera: true,
    hasRearCamera: false,
    hasMicrophone: true,
  });
  assert.equal(unsupported.code, 'VIDEO_UNSUPPORTED');
  assert.equal(unsupported.state, 'unsupported');
});

test('classifyVideoCaptureFailure separates Android runtime denial, WebView denial, camera unavailable/busy, mic unavailable, and interrupted init', () => {
  const notAllowed = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });

  const webViewAfterAndroidGranted = classifyVideoCaptureFailure({
    isAndroidNative: true,
    androidPermissionsGranted: true,
    hasCamera: true,
    hasMicrophone: true,
    error: notAllowed,
  });
  assert.equal(webViewAfterAndroidGranted.code, 'WEBVIEW_PERMISSION_DENIED');
  assert.ok(webViewAfterAndroidGranted.message.includes('WebView'));

  const androidRuntimeDenied = classifyVideoCaptureFailure({
    isAndroidNative: true,
    androidPermissionsGranted: false,
    error: notAllowed,
  });
  assert.equal(androidRuntimeDenied.code, 'ANDROID_PERMISSION_DENIED');

  const browserDenied = classifyVideoCaptureFailure({
    isAndroidNative: false,
    error: notAllowed,
  });
  assert.equal(browserDenied.code, 'WEBVIEW_PERMISSION_DENIED');

  const noCamera = classifyVideoCaptureFailure({
    isAndroidNative: true,
    androidPermissionsGranted: true,
    hasCamera: false,
    hasMicrophone: true,
    availableVideoInputs: 0,
    availableAudioInputs: 1,
    error: Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }),
  });
  assert.equal(noCamera.code, 'CAMERA_UNAVAILABLE');

  const busyCamera = classifyVideoCaptureFailure({
    isAndroidNative: true,
    androidPermissionsGranted: true,
    error: Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' }),
  });
  assert.equal(busyCamera.code, 'DEVICE_BUSY');

  const noMicNotFound = classifyVideoCaptureFailure({
    isAndroidNative: false,
    availableVideoInputs: 1,
    availableAudioInputs: 0,
    error: Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }),
  });
  assert.equal(noMicNotFound.code, 'MICROPHONE_UNAVAILABLE');

  const busyMic = classifyVideoCaptureFailure({
    isAndroidNative: false,
    error: Object.assign(new Error('Audio microphone source in use'), { name: 'NotReadableError' }),
  });
  assert.equal(busyMic.code, 'MICROPHONE_UNAVAILABLE');

  const aborted = classifyVideoCaptureFailure({
    isAndroidNative: true,
    androidPermissionsGranted: true,
    error: Object.assign(new Error('Aborted'), { name: 'AbortError' }),
  });
  assert.equal(aborted.code, 'RECORDING_INTERRUPTED');
});
