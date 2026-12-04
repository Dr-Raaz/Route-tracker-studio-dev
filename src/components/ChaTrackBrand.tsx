import React from 'react';

export const CHATRACK_HORIZONTAL_LOGO_SRC = '/branding/chatrack-horizontal.jpg';
export const CHATRACK_SQUARE_LOGO_SRC = '/branding/chatrack-square.jpg';
export const CHATRACK_EMBLEM_SRC = '/branding/chatrack-emblem.png';

interface BrandAssetProps {
  className?: string;
  alt?: string;
}

/**
 * Official ChaTrack horizontal logo lockup framed cleanly on its native deep-navy canvas
 * so it blends harmoniously across both Liquid Glass (light/dark) and 3D Theme palettes.
 */
export const ChaTrackHorizontalLogo: React.FC<BrandAssetProps> = ({
  className = 'h-10 w-[96px] rounded-xl',
  alt = 'ChaTrack — Connect & Track',
}) => (
  <span
    className={`relative inline-flex items-center justify-center overflow-hidden bg-[#0A172A] border border-slate-900/15 dark:border-white/15 shadow-sm shrink-0 ${className}`}
  >
    <img
      src={CHATRACK_HORIZONTAL_LOGO_SRC}
      alt={alt}
      className="h-full w-full object-cover object-center select-none pointer-events-none"
      draggable={false}
    />
  </span>
);

/**
 * Compact square CT emblem extracted from the official ChaTrack square logo
 * for tight slots where the full horizontal wordmark would not fit cleanly.
 */
export const ChaTrackEmblem: React.FC<BrandAssetProps> = ({
  className = 'w-9 h-9 rounded-xl',
  alt = 'ChaTrack emblem',
}) => (
  <span
    className={`relative inline-flex items-center justify-center overflow-hidden bg-[#0A172A] border border-slate-900/15 dark:border-white/15 shadow-sm shrink-0 ${className}`}
  >
    <img
      src={CHATRACK_EMBLEM_SRC}
      alt={alt}
      className="h-full w-full object-cover select-none pointer-events-none"
      draggable={false}
    />
  </span>
);
