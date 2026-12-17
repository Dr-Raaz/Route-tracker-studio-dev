import QRCode from 'qrcode';
import { Capacitor } from '@capacitor/core';

export const CHATRACK_ANDROID_CUSTOM_SCHEME = 'com.wayline.gps';

function readPublicAppUrlEnv(): string | null {
  try {
    const env = (import.meta as unknown as { env?: Record<string, unknown> }).env;
    const raw = typeof env?.VITE_PUBLIC_APP_URL === 'string' ? env.VITE_PUBLIC_APP_URL.trim() : '';
    if (!raw) return null;
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export interface BuildGroupRideInviteUrlOptions {
  publicAppUrl?: string | null;
  windowOrigin?: string | null;
  isNativePlatform?: boolean;
}

/**
 * Builds an invitation URL using ChaTrack's real runtime URL or existing
 * Capacitor custom URL scheme (`com.wayline.gps://group-ride/join`) without
 * inventing a separate domain.
 */
export function buildGroupRideInviteUrl(
  inviteToken: string,
  options?: BuildGroupRideInviteUrlOptions
): string {
  const token = inviteToken.trim();
  const configuredOrigin = options?.publicAppUrl?.trim() || readPublicAppUrlEnv();
  if (configuredOrigin) {
    const normalizedOrigin = configuredOrigin.replace(/\/+$/, '');
    return `${normalizedOrigin}/?grInvite=${encodeURIComponent(token)}`;
  }

  const isNative =
    typeof options?.isNativePlatform === 'boolean'
      ? options.isNativePlatform
      : Capacitor.isNativePlatform();

  const runtimeOrigin =
    options?.windowOrigin ??
    (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : null);

  if (!isNative && runtimeOrigin && /^https?:\/\//i.test(runtimeOrigin)) {
    return `${runtimeOrigin.replace(/\/+$/, '')}/?grInvite=${encodeURIComponent(token)}`;
  }

  return `${CHATRACK_ANDROID_CUSTOM_SCHEME}://group-ride/join?grInvite=${encodeURIComponent(token)}`;
}

export async function generateGroupRideInviteQrDataUrl(inviteUrl: string): Promise<string> {
  return QRCode.toDataURL(inviteUrl, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 240,
    color: {
      dark: '#0F172A',
      light: '#FFFFFF',
    },
  });
}
