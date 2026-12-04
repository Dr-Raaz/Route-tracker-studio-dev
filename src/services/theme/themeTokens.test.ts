import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKGROUND_TONES,
  SURFACE_TONES,
  getHexContrastRatio,
  pickBestTextColor,
  resolve3DThemeTokens,
} from './themeTokens';
import type { Design3Background, Design3Surface } from '../../types/settings';

const BACKGROUND_KEYS = Object.keys(BACKGROUND_TONES) as Design3Background[];
const SURFACE_KEYS = Object.keys(SURFACE_TONES) as Design3Surface[];

test('3D Theme exposes exactly 5 backgrounds and 5 surfaces (25 combinations)', () => {
  assert.equal(BACKGROUND_KEYS.length, 5);
  assert.equal(SURFACE_KEYS.length, 5);
});

test('Every background and surface tone has valid 6-char hex and distinct palette values', () => {
  const bgHexes = BACKGROUND_KEYS.map((k) => BACKGROUND_TONES[k].hex);
  const bgRendered = BACKGROUND_KEYS.map((k) => BACKGROUND_TONES[k].renderedHex);
  const surfHexes = SURFACE_KEYS.map((k) => SURFACE_TONES[k].hex);
  const surfRendered = SURFACE_KEYS.map((k) => SURFACE_TONES[k].renderedHex);

  assert.equal(new Set(bgHexes).size, 5);
  assert.equal(new Set(bgRendered).size, 5);
  assert.equal(new Set(surfHexes).size, 5);
  assert.equal(new Set(surfRendered).size, 5);

  for (const hex of [...bgHexes, ...bgRendered, ...surfHexes, ...surfRendered]) {
    assert.match(hex, /^#[0-9a-f]{6}$/i);
  }
});

test('All 10 background & surface swatch checkmarks meet WCAG AA (>= 4.5:1)', () => {
  for (const opt of [...Object.values(BACKGROUND_TONES), ...Object.values(SURFACE_TONES)]) {
    const checkHex = pickBestTextColor(opt.hex, 4.5, 4.5).primaryHex;
    const ratio = getHexContrastRatio(checkHex, opt.hex);
    assert.ok(
      ratio >= 4.5,
      `Expected swatch checkmark contrast >= 4.5 on ${opt.id} (${opt.hex}), got ${ratio.toFixed(2)}`
    );
  }
});

test('WCAG AA contrast & structural validation across all 25 background & surface combinations', () => {
  for (const bg of BACKGROUND_KEYS) {
    for (const surface of SURFACE_KEYS) {
      const tokens = resolve3DThemeTokens(bg, surface);
      const combo = `bg=${bg}, surface=${surface}`;

      // 1. Primary and muted text on both primary surface and secondary surface >= 4.5:1
      assert.ok(
        getHexContrastRatio(tokens.primaryTextHex, tokens.surfaceHex) >= 4.5,
        `Primary text on primary surface failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.primaryTextHex, tokens.surfaceSecondaryHex) >= 4.5,
        `Primary text on secondary surface failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.mutedTextHex, tokens.surfaceHex) >= 4.5,
        `Muted text on primary surface failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.mutedTextHex, tokens.surfaceSecondaryHex) >= 4.5,
        `Muted text on secondary surface failed for ${combo}`
      );

      // 2. Inset well primary and muted text >= 4.5:1
      assert.ok(
        getHexContrastRatio(tokens.insetTextHex, tokens.surfaceInsetHex) >= 4.5,
        `Inset text failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.insetMutedHex, tokens.surfaceInsetHex) >= 4.5,
        `Inset muted text failed for ${combo}`
      );

      // 3. App background primary and muted text >= 4.5:1
      assert.ok(
        getHexContrastRatio(tokens.bgPrimaryTextHex, tokens.backgroundHex) >= 4.5,
        `Background primary text failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.bgMutedTextHex, tokens.backgroundHex) >= 4.5,
        `Background muted text failed for ${combo}`
      );

      // 4. Accents, soft accent badges, destructive buttons, and navigation states >= 4.5:1
      assert.ok(
        getHexContrastRatio(tokens.accentTextHex, tokens.accentHex) >= 4.5,
        `Accent button text contrast failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.accentOnSurfaceHex, tokens.surfaceHex) >= 4.5,
        `Accent-on-surface contrast failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.accentOnInsetHex, tokens.surfaceInsetHex) >= 4.5,
        `Accent-on-inset contrast failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.accentOnBgHex, tokens.backgroundHex) >= 4.5,
        `Accent-on-bg contrast failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.accentSoftTextHex, tokens.accentSoftBgHex) >= 4.5,
        `Accent-soft text contrast failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.dangerBtnTextHex, tokens.dangerBtnBgHex) >= 4.5,
        `Danger button contrast failed for ${combo}`
      );
      assert.notEqual(tokens.navActiveBgHex, tokens.surfaceHex);
      assert.ok(
        getHexContrastRatio(tokens.navActiveTextHex, tokens.navActiveBgHex) >= 4.5,
        `Nav active pill contrast failed for ${combo}`
      );
      assert.ok(
        getHexContrastRatio(tokens.navInactiveTextHex, tokens.surfaceHex) >= 4.5,
        `Nav inactive label contrast failed for ${combo}`
      );

      // 5. Semantic status palettes meet >= 4.5:1 text & >= 3.0:1 icon contrast on both status bg & card surface
      for (const [kind, pal] of [
        ['success', tokens.statusSuccess],
        ['warning', tokens.statusWarning],
        ['danger', tokens.statusDanger],
        ['info', tokens.statusInfo],
      ] as const) {
        assert.ok(
          getHexContrastRatio(pal.text, pal.bg) >= 4.5,
          `Status ${kind} text on status bg failed for ${combo}`
        );
        assert.ok(
          getHexContrastRatio(pal.text, tokens.surfaceHex) >= 4.5,
          `Status ${kind} text directly on card surface failed for ${combo}`
        );
        assert.ok(
          getHexContrastRatio(pal.icon, pal.bg) >= 3.0,
          `Status ${kind} icon on status bg failed for ${combo}`
        );
        assert.ok(
          getHexContrastRatio(pal.icon, tokens.surfaceHex) >= 3.0,
          `Status ${kind} icon directly on card surface failed for ${combo}`
        );
      }

      // 6. Required CSS variable set completeness
      for (const key of [
        '--w3d-bg',
        '--w3d-bg-text',
        '--w3d-bg-muted',
        '--w3d-surface',
        '--w3d-surface-secondary',
        '--w3d-surface-inset',
        '--w3d-text',
        '--w3d-text-muted',
        '--w3d-inset-text',
        '--w3d-inset-muted',
        '--w3d-accent',
        '--w3d-accent-text',
        '--w3d-accent-on-surface',
        '--w3d-accent-on-inset',
        '--w3d-accent-on-bg',
        '--w3d-nav-active-bg',
        '--w3d-nav-active-text',
        '--w3d-shadow-raised',
        '--w3d-shadow-inset',
        '--w3d-card-border',
        '--w3d-focus-ring',
      ]) {
        assert.ok(tokens.cssVariables[key], `Missing CSS variable ${key} for ${combo}`);
      }
    }
  }
});

test('Low-separation pairs reinforce card edge definition with stronger border & ambient ring', () => {
  const lowSep = resolve3DThemeTokens('porcelain', 'ivory');
  assert.match(lowSep.cssVariables['--w3d-shadow-raised'], /^0 0 0 1px /);

  const lowSepDark = resolve3DThemeTokens('charcoal', 'graphite');
  assert.match(lowSepDark.cssVariables['--w3d-shadow-raised'], /^0 0 0 1px /);

  const highSep = resolve3DThemeTokens('charcoal', 'ivory');
  assert.doesNotMatch(highSep.cssVariables['--w3d-shadow-raised'], /^0 0 0 1px /);
});
