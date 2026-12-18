import test from 'node:test';
import assert from 'node:assert/strict';
import jsQR from 'jsqr';
import {
  encodeGroupRideQrPayload,
  generateQrCodeMatrix,
  isValidGroupRideQrToken,
  parseGroupRideQrToken,
  renderQrCodeRgbaBuffer,
  renderQrCodeSvgPath,
} from './qrCodeMatrix';

test('Group Ride QR payload validator accepts opaque grq_ tokens and rejects passwords, URLs, and blobs', () => {
  const valid = 'grq_AbC123_xyz789-QWERTY';
  assert.equal(isValidGroupRideQrToken(valid), true);
  assert.equal(encodeGroupRideQrPayload(`  ${valid}  `), valid);
  assert.equal(parseGroupRideQrToken(` ${valid}\n`), valid);

  const rejectedPayloads = [
    '',
    'grq_short',
    'https://chatrack.app/join?token=grq_AbC123_xyz789',
    '{"rideId":"123","password":"secret"}',
    'chatrack://group-ride/abc',
    'my_plaintext_password_1234',
  ];

  for (const payload of rejectedPayloads) {
    assert.equal(parseGroupRideQrToken(payload), null);
    assert.throws(() => encodeGroupRideQrPayload(payload));
  }
});

test('Generated Group Ride QR matrices render valid SVG/RGBA output and decode cleanly via jsQR', () => {
  const sampleTokens = [
    'grq_v1_token_0123456789ab',
    'grq_c38f1c9a0e4441f89b6d7c1234567890abcdef',
    'grq_long_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789_abcdef_xyz',
  ];

  for (const token of sampleTokens) {
    const payload = encodeGroupRideQrPayload(token);
    const matrix = generateQrCodeMatrix(payload);
    assert.ok(matrix.version >= 1 && matrix.version <= 6);
    assert.equal(matrix.modules.length, matrix.size);
    assert.equal(matrix.modules[0].length, matrix.size);

    const svg = renderQrCodeSvgPath(matrix, 4);
    assert.equal(svg.viewBoxSize, matrix.size + 8);
    assert.ok(svg.pathData.includes('h1v1h-1z'));

    const rgba = renderQrCodeRgbaBuffer(matrix, 6, 4);
    assert.equal(rgba.width, (matrix.size + 8) * 6);
    assert.equal(rgba.height, rgba.width);

    const decoded = jsQR(rgba.data, rgba.width, rgba.height, {
      inversionAttempts: 'dontInvert',
    });
    assert.ok(decoded, `jsQR failed to decode generated QR matrix for token ${token}`);
    assert.equal(decoded.data, token);
    assert.equal(parseGroupRideQrToken(decoded.data), token);
  }
});
