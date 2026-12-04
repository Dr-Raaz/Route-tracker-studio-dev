import type { Design3Background, Design3Surface } from '../../types/settings';

export interface ColorRgb {
  r: number;
  g: number;
  b: number;
}

export interface ToneDefinition<T extends string> {
  id: T;
  label: string;
  /** Swatch hex displayed in pickers (matches Design-3 approved swatches) */
  hex: string;
  /** Contrast-tuned base hex used in production rendering when needed for WCAG AA */
  renderedHex: string;
}

export const BACKGROUND_TONES: Record<Design3Background, ToneDefinition<Design3Background>> = {
  porcelain: { id: 'porcelain', label: 'Porcelain', hex: '#e9e7e1', renderedHex: '#e9e7e1' },
  oat: { id: 'oat', label: 'Oat', hex: '#d8d2c8', renderedHex: '#d8d2c8' },
  sage: { id: 'sage', label: 'Sage', hex: '#b8c2b3', renderedHex: '#b8c2b3' },
  stone: { id: 'stone', label: 'Stone', hex: '#77746e', renderedHex: '#6b6862' },
  charcoal: { id: 'charcoal', label: 'Charcoal', hex: '#343638', renderedHex: '#343638' },
};

export const SURFACE_TONES: Record<Design3Surface, ToneDefinition<Design3Surface>> = {
  ivory: { id: 'ivory', label: 'Ivory', hex: '#f8f6f0', renderedHex: '#f8f6f0' },
  mist: { id: 'mist', label: 'Mist', hex: '#e8e5de', renderedHex: '#e8e5de' },
  taupe: { id: 'taupe', label: 'Taupe', hex: '#c9c1b5', renderedHex: '#c9c1b5' },
  slate: { id: 'slate', label: 'Slate', hex: '#777c78', renderedHex: '#656a66' },
  graphite: { id: 'graphite', label: 'Graphite', hex: '#44484a', renderedHex: '#44484a' },
};

export function hexToRgb(hex: string): ColorRgb {
  const cleanHex = hex.replace('#', '').trim();
  const fullHex = cleanHex.length === 3
    ? cleanHex.split('').map((c) => c + c).join('')
    : cleanHex;
  const num = parseInt(fullHex, 16);
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255,
  };
}

export function rgbToHex({ r, g, b }: ColorRgb): string {
  const clamp = (val: number) => Math.min(255, Math.max(0, Math.round(val)));
  const toHex = (val: number) => clamp(val).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function mixHex(hexA: string, hexB: string, weightB: number): string {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const t = Math.max(0, Math.min(1, weightB));
  return rgbToHex({
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  });
}

/**
 * Calculates WCAG 2.1 relative luminance for an sRGB color.
 */
export function getRelativeLuminance(rgb: ColorRgb): number {
  const linearize = (c: number): number => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const rL = linearize(rgb.r);
  const gL = linearize(rgb.g);
  const bL = linearize(rgb.b);
  return 0.2126 * rL + 0.7152 * gL + 0.0722 * bL;
}

/**
 * Calculates WCAG 2.1 contrast ratio between two relative luminances.
 * Returns a value between 1 and 21.
 */
export function getContrastRatio(l1: number, l2: number): number {
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function getHexContrastRatio(hex1: string, hex2: string): number {
  const lum1 = getRelativeLuminance(hexToRgb(hex1));
  const lum2 = getRelativeLuminance(hexToRgb(hex2));
  return getContrastRatio(lum1, lum2);
}

export interface SemanticStatusPalette {
  bg: string;
  text: string;
  border: string;
  icon: string;
}

export interface Resolved3DThemeTokens {
  backgroundHex: string;
  surfaceHex: string;
  surfaceSecondaryHex: string;
  surfaceInsetHex: string;
  primaryTextHex: string;
  mutedTextHex: string;
  insetTextHex: string;
  insetMutedHex: string;
  bgPrimaryTextHex: string;
  bgMutedTextHex: string;
  accentHex: string;
  accentHoverHex: string;
  accentTextHex: string;
  accentOnSurfaceHex: string;
  accentOnInsetHex: string;
  accentOnBgHex: string;
  accentSoftBgHex: string;
  accentSoftTextHex: string;
  navActiveBgHex: string;
  navActiveTextHex: string;
  navInactiveTextHex: string;
  dangerBtnBgHex: string;
  dangerBtnTextHex: string;
  statusSuccess: SemanticStatusPalette;
  statusWarning: SemanticStatusPalette;
  statusDanger: SemanticStatusPalette;
  statusInfo: SemanticStatusPalette;
  borderHex: string;
  cardBorderHex: string;
  focusRingHex: string;
  isDarkBackground: boolean;
  isDarkSurface: boolean;
  cssVariables: Record<string, string>;
}

const DARK_PRIMARY_CANDIDATES = ['#121314', '#1a1c1d', '#242628', '#2d2f30'];
const DARK_MUTED_CANDIDATES = ['#525457', '#45474a', '#393b3e', '#2d2f32', '#1e2022', '#111214'];
const LIGHT_PRIMARY_CANDIDATES = ['#faf9f6', '#ffffff'];
const LIGHT_MUTED_CANDIDATES = ['#d8d6cf', '#e4e2dc', '#eeede8', '#f6f5f1', '#ffffff'];

function pickContrastPair(
  backgrounds: string[],
  minPrimaryRatio = 4.5,
  minMutedRatio = 4.5
): { primaryHex: string; mutedHex: string; isDarkText: boolean } {
  const minLum = Math.min(...backgrounds.map((b) => getRelativeLuminance(hexToRgb(b))));
  const maxLum = Math.max(...backgrounds.map((b) => getRelativeLuminance(hexToRgb(b))));
  const blackWorst = getContrastRatio(minLum, 0);
  const whiteWorst = getContrastRatio(maxLum, 1);

  if (blackWorst >= whiteWorst) {
    let primaryHex = '#0a0b0c';
    for (const cand of DARK_PRIMARY_CANDIDATES) {
      if (backgrounds.every((b) => getHexContrastRatio(cand, b) >= minPrimaryRatio)) {
        primaryHex = cand;
      }
    }
    let mutedHex = primaryHex;
    for (const cand of DARK_MUTED_CANDIDATES) {
      if (backgrounds.every((b) => getHexContrastRatio(cand, b) >= minMutedRatio)) {
        mutedHex = cand;
        break;
      }
    }
    return { primaryHex, mutedHex, isDarkText: true };
  }

  let primaryHex = '#ffffff';
  for (const cand of LIGHT_PRIMARY_CANDIDATES) {
    if (backgrounds.every((b) => getHexContrastRatio(cand, b) >= minPrimaryRatio)) {
      primaryHex = cand;
      break;
    }
  }
  let mutedHex = primaryHex;
  for (const cand of LIGHT_MUTED_CANDIDATES) {
    if (backgrounds.every((b) => getHexContrastRatio(cand, b) >= minMutedRatio)) {
      mutedHex = cand;
      break;
    }
  }
  return { primaryHex, mutedHex, isDarkText: false };
}

export function pickBestTextColor(
  bgHex: string,
  minPrimaryRatio = 4.5,
  minMutedRatio = 4.5
): { primaryHex: string; mutedHex: string; isDarkText: boolean } {
  return pickContrastPair([bgHex], minPrimaryRatio, minMutedRatio);
}

function pickHighestContrastColor(candidates: string[], backgroundHex: string, minRatio: number): string {
  for (const cand of candidates) {
    if (getHexContrastRatio(cand, backgroundHex) >= minRatio) {
      return cand;
    }
  }
  // Fallback guaranteed black or white
  return getHexContrastRatio('#ffffff', backgroundHex) >= getHexContrastRatio('#0a0b0c', backgroundHex)
    ? '#ffffff'
    : '#0a0b0c';
}

function resolveSemanticPalette(
  kind: 'success' | 'warning' | 'danger' | 'info',
  isDarkSurface: boolean
): SemanticStatusPalette {
  if (!isDarkSurface) {
    switch (kind) {
      case 'success':
        return { bg: '#e3f1e8', text: '#0f3d26', border: '#84c29a', icon: '#155736' };
      case 'warning':
        return { bg: '#f6ebd2', text: '#4e2f05', border: '#cfad68', icon: '#6b4006' };
      case 'danger':
        return { bg: '#f7e1e4', text: '#69101f', border: '#d98f99', icon: '#8c1627' };
      case 'info':
        return { bg: '#e1ecf6', text: '#143a5e', border: '#8fb4d9', icon: '#194a8a' };
    }
  }
  switch (kind) {
    case 'success':
      return { bg: '#253d30', text: '#e6fcf0', border: '#4e7c62', icon: '#befae0' };
    case 'warning':
      return { bg: '#453821', text: '#fef5dc', border: '#8a6f3d', icon: '#fde68a' };
    case 'danger':
      return { bg: '#4a282e', text: '#fff0f2', border: '#8f4c57', icon: '#fecdd3' };
    case 'info':
      return { bg: '#27394a', text: '#eaf4ff', border: '#4c6d8c', icon: '#bfdbfe' };
  }
}

export interface NeumorphicShadowPalette {
  lightRgb: ColorRgb;
  darkRgb: ColorRgb;
  lightAlpha: number;
  insetLightAlpha: number;
  darkAlpha: number;
  lightColor: string;
  insetLightColor: string;
  darkColor: string;
  borderColor: string;
  cardBorderColor: string;
  lowSepBorderColor: string;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function formatRgba(rgb: ColorRgb, alpha: number): string {
  const roundedAlpha = Math.round(alpha * 1000) / 1000;
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${roundedAlpha})`;
}

/**
 * Derives palette-aware soft neumorphism highlight, shadow, and bevel border
 * colors from the actual rendered canvas or surface hex rather than hardcoded
 * pure white, preventing harsh white halos on colored, mid-tone, and dark tones.
 */
export function deriveNeumorphicShadowPalette(baseHex: string): NeumorphicShadowPalette {
  const lum = getRelativeLuminance(hexToRgb(baseHex));

  let lightMix: number;
  let lightAlpha: number;
  let insetLightAlpha: number;
  let darkMix: number;
  let darkAlpha: number;

  if (lum >= 0.72) {
    // Very light neutral surfaces (mist, porcelain, ivory)
    const t = clamp01((lum - 0.72) / 0.25);
    lightMix = 0.56 + 0.14 * t;
    lightAlpha = 0.64 + 0.08 * t;
    insetLightAlpha = 0.56 + 0.06 * t;
    darkMix = 0.72;
    darkAlpha = 0.24 - 0.03 * t;
  } else if (lum >= 0.35) {
    // Medium-light & colored tones (sage, taupe, oat):
    // Keep highlights strictly palette-tinted and restrained so no white halo appears.
    const t = clamp01((lum - 0.35) / 0.37);
    lightMix = 0.32 + 0.22 * t;
    lightAlpha = 0.44 + 0.15 * t;
    insetLightAlpha = 0.38 + 0.12 * t;
    darkMix = 0.72;
    darkAlpha = 0.29 - 0.04 * t;
  } else {
    // Mid-dark & dark tones (charcoal, graphite, stone, slate)
    const t = clamp01(lum / 0.35);
    lightMix = 0.18 + 0.13 * t;
    lightAlpha = 0.24 + 0.14 * t;
    insetLightAlpha = 0.20 + 0.12 * t;
    darkMix = 0.85;
    darkAlpha = 0.58 - 0.22 * t;
  }

  const lightTintHex = mixHex(baseHex, '#ffffff', lightMix);
  const darkTintHex = mixHex(baseHex, lum >= 0.35 ? '#0e1012' : '#050608', darkMix);

  const lightRgb = hexToRgb(lightTintHex);
  const darkRgb = hexToRgb(darkTintHex);

  const isLightBase = lum >= 0.35;
  const borderColor = isLightBase
    ? formatRgba(darkRgb, 0.16)
    : formatRgba(lightRgb, 0.22);
  const cardBorderColor = isLightBase
    ? formatRgba(darkRgb, 0.11)
    : formatRgba(lightRgb, 0.14);
  const lowSepBorderColor = isLightBase
    ? formatRgba(darkRgb, 0.24)
    : formatRgba(lightRgb, 0.26);

  return {
    lightRgb,
    darkRgb,
    lightAlpha,
    insetLightAlpha,
    darkAlpha,
    lightColor: formatRgba(lightRgb, lightAlpha),
    insetLightColor: formatRgba(lightRgb, insetLightAlpha),
    darkColor: formatRgba(darkRgb, darkAlpha),
    borderColor,
    cardBorderColor,
    lowSepBorderColor,
  };
}

/**
 * Resolves semantic design tokens and CSS variables dynamically,
 * guaranteed to meet WCAG AA contrast across all 25 background/surface tone pairs.
 */
export function resolve3DThemeTokens(
  background: Design3Background,
  surface: Design3Surface
): Resolved3DThemeTokens {
  const bgDef = BACKGROUND_TONES[background] ?? BACKGROUND_TONES.porcelain;
  const surfDef = SURFACE_TONES[surface] ?? SURFACE_TONES.ivory;

  const backgroundHex = bgDef.renderedHex;
  const surfaceHex = surfDef.renderedHex;

  const bgLum = getRelativeLuminance(hexToRgb(backgroundHex));
  const surfLum = getRelativeLuminance(hexToRgb(surfaceHex));
  const bgTextInitial = pickBestTextColor(backgroundHex, 4.5, 4.5);
  const surfTextInitial = pickBestTextColor(surfaceHex, 4.5, 4.5);

  const isDarkBackground = !bgTextInitial.isDarkText;
  const isDarkSurface = !surfTextInitial.isDarkText;

  const bgShadows = deriveNeumorphicShadowPalette(backgroundHex);
  const surfShadows = deriveNeumorphicShadowPalette(surfaceHex);

  // Secondary & recessed inset surfaces derived cleanly from surface tone
  const surfaceSecondaryHex = !isDarkSurface
    ? mixHex(surfaceHex, '#000000', 0.035)
    : mixHex(surfaceHex, '#000000', 0.08);
  const surfaceInsetHex = !isDarkSurface
    ? mixHex(surfaceHex, '#000000', 0.085)
    : mixHex(surfaceHex, '#000000', 0.18);

  // Verify text contrast simultaneously against primary AND secondary surface
  const surfText = pickContrastPair([surfaceHex, surfaceSecondaryHex], 4.5, 4.5);
  const primaryTextHex = surfText.primaryHex;
  const mutedTextHex = surfText.mutedHex;

  // Verify inset text contrast against recessed surface wells
  const insetText = pickBestTextColor(surfaceInsetHex, 4.5, 4.5);
  const insetTextHex = insetText.primaryHex;
  const insetMutedHex = insetText.mutedHex;

  const bgPrimaryTextHex = bgTextInitial.primaryHex;
  const bgMutedTextHex = bgTextInitial.mutedHex;

  // Tactile Design-3 sage-teal accent, calibrated per surface/background luminance
  const accentHex = !isDarkSurface ? '#385e5b' : '#2a6b66';
  const accentHoverHex = !isDarkSurface ? '#2d4d4a' : '#225955';
  const accentTextHex = '#ffffff';
  const accentBorderHex = 'rgba(18, 38, 36, 0.22)';
  const accentActiveBorderHex = !isDarkSurface ? '#385e5b' : '#5e9e98';

  const accentOnLightSurfaceCandidates = ['#244744', '#2e5754', '#38625e'];
  const accentOnDarkSurfaceCandidates = ['#a4dbd6', '#92d0ca', '#7fc4bd'];
  const accentOnSurfaceHex = !isDarkSurface
    ? pickHighestContrastColor(accentOnLightSurfaceCandidates, surfaceHex, 4.5)
    : pickHighestContrastColor(accentOnDarkSurfaceCandidates, surfaceHex, 4.5);
  const accentOnInsetHex = !isDarkSurface
    ? pickHighestContrastColor(accentOnLightSurfaceCandidates, surfaceInsetHex, 4.5)
    : pickHighestContrastColor(accentOnDarkSurfaceCandidates, surfaceInsetHex, 4.5);
  const accentOnBgHex = !isDarkBackground
    ? pickHighestContrastColor(accentOnLightSurfaceCandidates, backgroundHex, 4.5)
    : pickHighestContrastColor(accentOnDarkSurfaceCandidates, backgroundHex, 4.5);

  const accentSoftBgHex = !isDarkSurface
    ? mixHex(surfaceHex, '#385e5b', 0.14)
    : mixHex(surfaceHex, '#7ec4bd', 0.18);
  const accentSoftTextHex = !isDarkSurface
    ? pickHighestContrastColor(['#1b3836', '#102422', '#0a0b0c'], accentSoftBgHex, 4.5)
    : pickHighestContrastColor(['#e8faf8', '#ffffff'], accentSoftBgHex, 4.5);

  // Navigation active vs inactive states: crisp extruded/recessed separation
  const navActiveBgHex = accentHex;
  const navActiveTextHex = accentTextHex;
  const navInactiveTextHex = mutedTextHex;

  // Destructive button: high contrast white on deep crimson across all palettes
  const dangerBtnBgHex = '#b91c1c';
  const dangerBtnTextHex = '#ffffff';

  const statusSuccess = resolveSemanticPalette('success', isDarkSurface);
  const statusWarning = resolveSemanticPalette('warning', isDarkSurface);
  const statusDanger = resolveSemanticPalette('danger', isDarkSurface);
  const statusInfo = resolveSemanticPalette('info', isDarkSurface);

  // Borders: strengthen bevel subtly when background & surface luminance are close
  const lowSeparation = Math.abs(bgLum - surfLum) < 0.14;
  const borderHex = surfShadows.borderColor;
  const cardBorderHex = lowSeparation
    ? surfShadows.lowSepBorderColor
    : surfShadows.cardBorderColor;
  const focusRingHex = !isDarkSurface ? '#1d4ed8' : '#93c5fd';

  const raisedAmbient = lowSeparation
    ? `0 0 0 1px ${cardBorderHex}, 8px 8px 18px ${bgShadows.darkColor}, -8px -8px 18px ${bgShadows.lightColor}`
    : `8px 8px 18px ${bgShadows.darkColor}, -8px -8px 18px ${bgShadows.lightColor}`;

  const modalShadow = `0 22px 46px rgba(0, 0, 0, 0.30), 0 0 0 1px ${cardBorderHex}, inset 1px 1px 0 ${formatRgba(surfShadows.lightRgb, Math.min(0.45, surfShadows.insetLightAlpha))}`;
  const popoverShadow = `0 14px 30px rgba(0, 0, 0, 0.20), 0 0 0 1px ${cardBorderHex}, inset 1px 1px 0 ${formatRgba(surfShadows.lightRgb, Math.min(0.42, surfShadows.insetLightAlpha))}`;

  const cssVariables: Record<string, string> = {
    '--w3d-bg': backgroundHex,
    '--w3d-bg-text': bgPrimaryTextHex,
    '--w3d-bg-muted': bgMutedTextHex,
    '--w3d-surface': surfaceHex,
    '--w3d-surface-secondary': surfaceSecondaryHex,
    '--w3d-surface-inset': surfaceInsetHex,
    '--w3d-text': primaryTextHex,
    '--w3d-text-muted': mutedTextHex,
    '--w3d-inset-text': insetTextHex,
    '--w3d-inset-muted': insetMutedHex,
    '--w3d-placeholder': insetMutedHex,
    '--w3d-accent': accentHex,
    '--w3d-accent-hover': accentHoverHex,
    '--w3d-accent-text': accentTextHex,
    '--w3d-accent-border': accentBorderHex,
    '--w3d-accent-active-border': accentActiveBorderHex,
    '--w3d-accent-on-surface': accentOnSurfaceHex,
    '--w3d-accent-on-inset': accentOnInsetHex,
    '--w3d-accent-on-bg': accentOnBgHex,
    '--w3d-accent-soft-bg': accentSoftBgHex,
    '--w3d-accent-soft-text': accentSoftTextHex,
    '--w3d-nav-active-bg': navActiveBgHex,
    '--w3d-nav-active-text': navActiveTextHex,
    '--w3d-nav-inactive-text': navInactiveTextHex,
    '--w3d-border': borderHex,
    '--w3d-card-border': cardBorderHex,
    '--w3d-focus-ring': focusRingHex,
    '--w3d-shadow-raised': raisedAmbient,
    '--w3d-shadow-surface-raised': `4px 4px 10px ${surfShadows.darkColor}, -4px -4px 10px ${surfShadows.lightColor}`,
    '--w3d-shadow-inset': `inset 3px 3px 7px ${surfShadows.darkColor}, inset -3px -3px 7px ${surfShadows.insetLightColor}`,
    '--w3d-shadow-button': `3px 3px 8px ${surfShadows.darkColor}, -3px -3px 8px ${surfShadows.lightColor}`,
    '--w3d-shadow-button-active': `inset 2px 2px 5px ${surfShadows.darkColor}, inset -2px -2px 5px ${surfShadows.insetLightColor}`,
    '--w3d-shadow-modal': modalShadow,
    '--w3d-shadow-popover': popoverShadow,
    '--w3d-pill-bg': surfaceHex,
    '--w3d-pill-active-bg': accentHex,
    '--w3d-pill-active-border': accentBorderHex,
    '--w3d-danger-btn-bg': dangerBtnBgHex,
    '--w3d-danger-btn-text': dangerBtnTextHex,
    '--w3d-success-bg': statusSuccess.bg,
    '--w3d-success-text': statusSuccess.text,
    '--w3d-success-border': statusSuccess.border,
    '--w3d-success-icon': statusSuccess.icon,
    '--w3d-warning-bg': statusWarning.bg,
    '--w3d-warning-text': statusWarning.text,
    '--w3d-warning-border': statusWarning.border,
    '--w3d-warning-icon': statusWarning.icon,
    '--w3d-danger-bg': statusDanger.bg,
    '--w3d-danger-text': statusDanger.text,
    '--w3d-danger-border': statusDanger.border,
    '--w3d-danger-icon': statusDanger.icon,
    '--w3d-info-bg': statusInfo.bg,
    '--w3d-info-text': statusInfo.text,
    '--w3d-info-border': statusInfo.border,
    '--w3d-info-icon': statusInfo.icon,
    '--w3d-overlay-scrim': !isDarkBackground ? 'rgba(18, 22, 26, 0.42)' : 'rgba(6, 8, 10, 0.62)',
    '--w3d-disabled-bg': surfaceSecondaryHex,
    '--w3d-disabled-text': mutedTextHex,
  };

  return {
    backgroundHex,
    surfaceHex,
    surfaceSecondaryHex,
    surfaceInsetHex,
    primaryTextHex,
    mutedTextHex,
    insetTextHex,
    insetMutedHex,
    bgPrimaryTextHex,
    bgMutedTextHex,
    accentHex,
    accentHoverHex,
    accentTextHex,
    accentOnSurfaceHex,
    accentOnInsetHex,
    accentOnBgHex,
    accentSoftBgHex,
    accentSoftTextHex,
    navActiveBgHex,
    navActiveTextHex,
    navInactiveTextHex,
    dangerBtnBgHex,
    dangerBtnTextHex,
    statusSuccess,
    statusWarning,
    statusDanger,
    statusInfo,
    borderHex,
    cardBorderHex,
    focusRingHex,
    isDarkBackground,
    isDarkSurface,
    cssVariables,
  };
}
