import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import jsQR from 'jsqr';
import { Camera, Upload, KeyRound, X } from 'lucide-react';
import { WaylineTracking } from '../../services/gps/WaylineTrackingPlugin';
import { parseGroupRideQrToken } from './qrCodeMatrix';

interface QrScannerPanelProps {
  onTokenScanned: (token: string) => void;
  onCancel?: () => void;
  isBusy?: boolean;
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<Array<{ rawValue?: string }>>;
}

declare global {
  interface Window {
    BarcodeDetector?: new (options?: { formats?: string[] }) => BarcodeDetectorLike;
  }
}

export const QrScannerPanel: React.FC<QrScannerPanelProps> = ({
  onTokenScanned,
  onCancel,
  isBusy = false,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [scanMessage, setScanMessage] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualToken, setManualToken] = useState('');

  const stopCamera = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraActive(false);
    setCameraStarting(false);
  }, []);

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, [stopCamera]);

  const handleDecodedPayload = useCallback(
    (rawValue: string): boolean => {
      const token = parseGroupRideQrToken(rawValue);
      if (!token) {
        setScanError(
          'That QR code is not a valid ChaTrack Group Ride token. Ask the ride leader to show their active Group Ride QR.'
        );
        return false;
      }
      setScanError(null);
      setScanMessage('Group Ride QR detected. Fetching ride preview...');
      stopCamera();
      onTokenScanned(token);
      return true;
    },
    [onTokenScanned, stopCamera]
  );

  const startCamera = useCallback(async () => {
    setScanError(null);
    setScanMessage(null);
    setCameraStarting(true);

    try {
      if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
        const perm = await WaylineTracking.checkCameraPermission?.();
        if (perm && perm.camera !== 'granted') {
          const requested = await WaylineTracking.requestCameraPermission?.();
          if (!requested || requested.camera !== 'granted') {
            setScanError(
              'Camera permission is required to scan a Group Ride QR code. You can also scan from an image or paste the QR token.'
            );
            setCameraStarting(false);
            return;
          }
        }
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        setScanError(
          'Live camera preview is unavailable on this browser. Upload a QR screenshot or paste the token.'
        );
        setCameraStarting(false);
        return;
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      streamRef.current = stream;

      const video = videoRef.current;
      if (!video) {
        stopCamera();
        return;
      }
      video.srcObject = stream;
      await video.play();
      setCameraActive(true);
      setCameraStarting(false);

      const detector =
        typeof window !== 'undefined' && window.BarcodeDetector
          ? new window.BarcodeDetector({ formats: ['qr_code'] })
          : null;

      let lastDecodeAttempt = 0;
      const tick = async (ts: number) => {
        if (!streamRef.current || !videoRef.current) return;
        const vid = videoRef.current;
        if (vid.readyState >= 2 && vid.videoWidth > 0 && ts - lastDecodeAttempt >= 160) {
          lastDecodeAttempt = ts;
          try {
            if (detector) {
              const detected = await detector.detect(vid);
              const firstRaw = detected.find((d) => typeof d.rawValue === 'string')?.rawValue;
              if (firstRaw && handleDecodedPayload(firstRaw)) {
                return;
              }
            } else {
              const canvas = canvasRef.current;
              if (canvas) {
                const targetWidth = Math.min(640, vid.videoWidth);
                const targetHeight = Math.max(
                  1,
                  Math.round((vid.videoHeight / vid.videoWidth) * targetWidth)
                );
                canvas.width = targetWidth;
                canvas.height = targetHeight;
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                if (ctx) {
                  ctx.drawImage(vid, 0, 0, targetWidth, targetHeight);
                  const imgData = ctx.getImageData(0, 0, targetWidth, targetHeight);
                  const decoded = jsQR(imgData.data, targetWidth, targetHeight, {
                    inversionAttempts: 'dontInvert',
                  });
                  if (decoded?.data && handleDecodedPayload(decoded.data)) {
                    return;
                  }
                }
              }
            }
          } catch {
            // Transient frame decode failure — continue scanning
          }
        }
        rafRef.current = requestAnimationFrame((nextTs) => {
          void tick(nextTs);
        });
      };

      rafRef.current = requestAnimationFrame((ts) => {
        void tick(ts);
      });
    } catch (err) {
      stopCamera();
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : 'Could not open camera for QR scanning.';
      setScanError(
        `${message} You can upload a QR image or paste the QR token instead.`
      );
    }
  }, [handleDecodedPayload, stopCamera]);

  const handleImageUpload = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      setScanError(null);
      setScanMessage(null);

      try {
        const bitmap = await createImageBitmap(file);
        const maxDim = 1024;
        const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = canvasRef.current ?? document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          setScanError('Could not read the selected image.');
          bitmap.close();
          return;
        }
        ctx.drawImage(bitmap, 0, 0, width, height);
        bitmap.close();
        const imgData = ctx.getImageData(0, 0, width, height);
        const decoded = jsQR(imgData.data, width, height, {
          inversionAttempts: 'attemptBoth',
        });
        if (!decoded?.data) {
          setScanError('No QR code found in that image.');
          return;
        }
        handleDecodedPayload(decoded.data);
      } catch {
        setScanError('Unable to decode QR code from the selected file.');
      }
    },
    [handleDecodedPayload]
  );

  const handleManualSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      handleDecodedPayload(manualToken);
    },
    [handleDecodedPayload, manualToken]
  );

  return (
    <div className="space-y-3 rounded-2xl border border-slate-200/80 dark:border-white/10 bg-slate-50/75 dark:bg-slate-900/60 p-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Scan Group Ride QR
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Scanning only previews the ride. You still request approval from the leader.
          </p>
        </div>
        {onCancel && (
          <button
            type="button"
            onClick={() => {
              stopCamera();
              onCancel();
            }}
            aria-label="Close QR scanner"
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Hidden processing canvas & image input */}
      <canvas ref={canvasRef} className="hidden" />
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        onChange={handleImageUpload}
        className="hidden"
      />

      {/* Camera viewfinder */}
      <div
        className={`relative overflow-hidden rounded-2xl border border-slate-200/80 dark:border-white/10 bg-slate-950 ${
          cameraActive ? 'aspect-[4/3]' : 'hidden'
        }`}
      >
        <video
          ref={videoRef}
          playsInline
          muted
          className="h-full w-full object-cover"
        />
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-44 w-44 rounded-2xl border-2 border-teal-400/90 shadow-[0_0_0_9999px_rgba(2,6,23,0.45)]" />
        </div>
        <button
          type="button"
          onClick={stopCamera}
          className="absolute bottom-3 right-3 min-h-[44px] rounded-xl bg-slate-900/85 px-3.5 py-2 text-xs font-semibold text-white border border-white/15"
        >
          Stop Camera
        </button>
      </div>

      <div className="flex flex-wrap gap-2">
        {!cameraActive && (
          <button
            type="button"
            disabled={cameraStarting || isBusy}
            onClick={() => void startCamera()}
            className="min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-500 text-white px-4 py-2 text-xs font-semibold transition-colors disabled:opacity-50"
          >
            <Camera className="h-4 w-4" />
            {cameraStarting ? 'Opening camera…' : 'Open Camera Scanner'}
          </button>
        )}

        <button
          type="button"
          disabled={isBusy}
          onClick={() => fileInputRef.current?.click()}
          className="min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 dark:border-white/15 bg-white dark:bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50"
        >
          <Upload className="h-4 w-4" />
          Scan QR Image
        </button>

        <button
          type="button"
          disabled={isBusy}
          onClick={() => setManualOpen((prev) => !prev)}
          className="min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 dark:border-white/15 bg-white dark:bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50"
        >
          <KeyRound className="h-4 w-4" />
          {manualOpen ? 'Hide Token Input' : 'Enter QR Token'}
        </button>
      </div>

      {manualOpen && (
        <form onSubmit={handleManualSubmit} className="flex flex-col sm:flex-row gap-2 pt-1">
          <input
            type="text"
            value={manualToken}
            onChange={(e) => setManualToken(e.target.value)}
            placeholder="grq_..."
            aria-label="Group Ride QR token"
            className="min-h-[44px] flex-1 rounded-xl border border-slate-200 dark:border-white/15 bg-white dark:bg-slate-900 px-3 text-sm text-slate-900 dark:text-slate-100"
          />
          <button
            type="submit"
            disabled={isBusy || !manualToken.trim()}
            className="min-h-[44px] rounded-xl bg-slate-900 dark:bg-teal-600 text-white px-4 text-xs font-semibold disabled:opacity-50"
          >
            Preview Ride
          </button>
        </form>
      )}

      {scanMessage && (
        <p className="text-xs font-medium text-teal-700 dark:text-teal-300">{scanMessage}</p>
      )}
      {scanError && (
        <p className="text-xs font-medium text-rose-600 dark:text-rose-400">{scanError}</p>
      )}
    </div>
  );
};
