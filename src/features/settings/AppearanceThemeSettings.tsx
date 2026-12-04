import React from 'react';
import { Check, Sparkles, Layers, Box } from 'lucide-react';
import type { AppSettings } from '../../types/settings';
import {
  BACKGROUND_TONES,
  SURFACE_TONES,
  pickBestTextColor,
  resolve3DThemeTokens,
} from '../../services/theme/themeTokens';

interface AppearanceThemeSettingsProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
}

export const AppearanceThemeSettings: React.FC<AppearanceThemeSettingsProps> = ({
  settings,
  onUpdateSettings,
}) => {
  const visualTheme = settings.visualTheme ?? 'liquid-glass';
  const design3Bg = settings.design3Background ?? 'porcelain';
  const design3Surface = settings.design3Surface ?? 'ivory';

  const resolvedTokens = resolve3DThemeTokens(design3Bg, design3Surface);

  const backgroundOptions = Object.values(BACKGROUND_TONES);
  const surfaceOptions = Object.values(SURFACE_TONES);

  return (
    <section
      className="w3d-card rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-3.5 sm:p-5 space-y-4"
      data-testid="appearance-theme-settings"
    >
      <div>
        <div className="flex items-center gap-2">
          <Sparkles className="w3d-accent-icon w-4 h-4 text-blue-600 dark:text-blue-400" />
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            Appearance / Theme
          </h2>
        </div>
        <p className="w3d-muted mt-0.5 text-xs text-slate-500 dark:text-slate-400">
          Choose between the signature Liquid Glass system and the tactile soft-neumorphic 3D Theme.
        </p>
      </div>

      {/* Theme Selection: Liquid Glass vs 3D Theme */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" role="radiogroup" aria-label="Visual theme system">
        {/* Liquid Glass Option */}
        <button
          type="button"
          role="radio"
          aria-checked={visualTheme === 'liquid-glass'}
          onClick={() => onUpdateSettings({ visualTheme: 'liquid-glass' })}
          className={`relative min-h-[44px] p-3.5 rounded-2xl text-left border transition-all ${
            visualTheme === 'liquid-glass'
              ? 'w3d-choice-active border-blue-600 dark:border-blue-500 bg-blue-50/70 dark:bg-blue-950/40 shadow-sm ring-1 ring-blue-600 dark:ring-blue-500'
              : 'w3d-choice-idle border-slate-200 dark:border-slate-800 bg-white/60 dark:bg-slate-900/50 hover:bg-slate-50 dark:hover:bg-slate-800/60'
          }`}
          data-testid="select-theme-liquid-glass"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="w3d-icon-badge w-7 h-7 rounded-lg bg-blue-100 dark:bg-blue-900/60 text-blue-700 dark:text-blue-300 flex items-center justify-center shrink-0">
                <Layers className="w-4 h-4" />
              </span>
              <div>
                <span className="block text-sm font-semibold text-slate-900 dark:text-white">
                  Liquid Glass
                </span>
                <span className="w3d-muted block text-[11px] text-slate-500 dark:text-slate-400">
                  Default system
                </span>
              </div>
            </div>
            {visualTheme === 'liquid-glass' && (
              <span className="w3d-check-badge w-5 h-5 rounded-full bg-blue-600 text-white flex items-center justify-center shrink-0">
                <Check className="w-3 h-3 stroke-[2.5]" />
              </span>
            )}
          </div>
          <p className="w3d-muted mt-2 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            Translucent frosted glass panels, vibrant blurs, and native light/dark ambient modes.
          </p>
        </button>

        {/* 3D Theme Option */}
        <button
          type="button"
          role="radio"
          aria-checked={visualTheme === '3d'}
          onClick={() => onUpdateSettings({ visualTheme: '3d' })}
          className={`relative min-h-[44px] p-3.5 rounded-2xl text-left border transition-all ${
            visualTheme === '3d'
              ? 'w3d-choice-active border-blue-600 dark:border-blue-500 bg-blue-50/70 dark:bg-blue-950/40 shadow-sm ring-1 ring-blue-600 dark:ring-blue-500'
              : 'w3d-choice-idle border-slate-200 dark:border-slate-800 bg-white/60 dark:bg-slate-900/50 hover:bg-slate-50 dark:hover:bg-slate-800/60'
          }`}
          data-testid="select-theme-3d"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="w3d-icon-badge w-7 h-7 rounded-lg bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
                <Box className="w-4 h-4" />
              </span>
              <div>
                <span className="block text-sm font-semibold text-slate-900 dark:text-white">
                  3D Theme
                </span>
                <span className="w3d-accent-text block text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">
                  Soft Neumorphism
                </span>
              </div>
            </div>
            {visualTheme === '3d' && (
              <span className="w3d-check-badge w-5 h-5 rounded-full bg-blue-600 text-white flex items-center justify-center shrink-0">
                <Check className="w-3 h-3 stroke-[2.5]" />
              </span>
            )}
          </div>
          <p className="w3d-muted mt-2 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            Tactile extruded surfaces, soft light-and-dark dual shadows, and 25 selectable tone palettes.
          </p>
        </button>
      </div>

      {/* 3D Tone Customization Controls */}
      {visualTheme === '3d' && (
        <div
          className="w3d-surface-secondary mt-3 p-3.5 sm:p-4 rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/70 space-y-4"
          data-testid="3d-theme-tone-picker"
        >
          {/* Background tone */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                Background Tone
              </span>
              <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400 capitalize">
                {BACKGROUND_TONES[design3Bg]?.label ?? design3Bg}
              </span>
            </div>
            <div className="grid grid-cols-5 gap-1 sm:gap-2" role="group" aria-label="Background tone options">
              {backgroundOptions.map((opt) => {
                const isSelected = design3Bg === opt.id;
                const checkColor = pickBestTextColor(opt.hex, 4.5, 4.5).primaryHex;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    title={opt.label}
                    aria-label={`Background tone ${opt.label}`}
                    aria-pressed={isSelected}
                    onClick={() => onUpdateSettings({ design3Background: opt.id })}
                    className={`w3d-swatch-btn flex flex-col items-center justify-center gap-1.5 min-h-[44px] px-0.5 py-2 sm:p-2 rounded-xl transition-all ${
                      isSelected
                        ? 'w3d-swatch-active ring-2 ring-blue-600 dark:ring-blue-400 bg-white dark:bg-slate-800 shadow-sm'
                        : 'hover:bg-white/60 dark:hover:bg-slate-800/50'
                    }`}
                    data-testid={`tone-bg-${opt.id}`}
                  >
                    <span
                      className="w-7 h-7 rounded-full border flex items-center justify-center shrink-0"
                      style={{
                        backgroundColor: opt.hex,
                        borderColor: 'var(--w3d-border, rgba(15, 23, 42, 0.14))',
                      }}
                    >
                      {isSelected && (
                        <Check
                          className="w-3.5 h-3.5 stroke-[3]"
                          style={{ color: checkColor }}
                        />
                      )}
                    </span>
                    <span className="w3d-muted text-[9.5px] sm:text-[10px] font-medium text-slate-600 dark:text-slate-300 truncate w-full text-center leading-tight">
                      {opt.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Foreground surface tone */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                Foreground Surface Tone
              </span>
              <span className="w3d-muted text-xs text-slate-500 dark:text-slate-400 capitalize">
                {SURFACE_TONES[design3Surface]?.label ?? design3Surface}
              </span>
            </div>
            <div className="grid grid-cols-5 gap-1 sm:gap-2" role="group" aria-label="Foreground surface tone options">
              {surfaceOptions.map((opt) => {
                const isSelected = design3Surface === opt.id;
                const checkColor = pickBestTextColor(opt.hex, 4.5, 4.5).primaryHex;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    title={opt.label}
                    aria-label={`Surface tone ${opt.label}`}
                    aria-pressed={isSelected}
                    onClick={() => onUpdateSettings({ design3Surface: opt.id })}
                    className={`w3d-swatch-btn flex flex-col items-center justify-center gap-1.5 min-h-[44px] px-0.5 py-2 sm:p-2 rounded-xl transition-all ${
                      isSelected
                        ? 'w3d-swatch-active ring-2 ring-blue-600 dark:ring-blue-400 bg-white dark:bg-slate-800 shadow-sm'
                        : 'hover:bg-white/60 dark:hover:bg-slate-800/50'
                    }`}
                    data-testid={`tone-surface-${opt.id}`}
                  >
                    <span
                      className="w-7 h-7 rounded-full border flex items-center justify-center shrink-0"
                      style={{
                        backgroundColor: opt.hex,
                        borderColor: 'var(--w3d-border, rgba(15, 23, 42, 0.14))',
                      }}
                    >
                      {isSelected && (
                        <Check
                          className="w-3.5 h-3.5 stroke-[3]"
                          style={{ color: checkColor }}
                        />
                      )}
                    </span>
                    <span className="w3d-muted text-[9.5px] sm:text-[10px] font-medium text-slate-600 dark:text-slate-300 truncate w-full text-center leading-tight">
                      {opt.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Dual Canvas + Raised Surface + Inset Control Live Preview */}
          <div
            className="p-3 rounded-2xl border transition-colors"
            style={{
              backgroundColor: resolvedTokens.backgroundHex,
              borderColor: resolvedTokens.borderHex,
            }}
            data-testid="3d-palette-live-preview"
          >
            <div
              className="p-3 rounded-xl border transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              style={{
                backgroundColor: resolvedTokens.surfaceHex,
                color: resolvedTokens.primaryTextHex,
                borderColor: resolvedTokens.cardBorderHex,
                boxShadow: resolvedTokens.cssVariables['--w3d-shadow-raised'],
              }}
            >
              <div className="min-w-0">
                <span className="text-xs font-semibold block">
                  {BACKGROUND_TONES[design3Bg]?.label} canvas + {SURFACE_TONES[design3Surface]?.label} surface
                </span>
                <span
                  className="text-[11px] block mt-0.5"
                  style={{ color: resolvedTokens.mutedTextHex }}
                >
                  Soft extruded elevation &amp; WCAG AA contrast verified
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span
                  className="px-2.5 py-1 rounded-lg text-[10px] font-mono font-medium"
                  style={{
                    backgroundColor: resolvedTokens.surfaceInsetHex,
                    color: resolvedTokens.insetTextHex,
                    boxShadow: resolvedTokens.cssVariables['--w3d-shadow-inset'],
                  }}
                >
                  Inset field
                </span>
                <span
                  className="px-2.5 py-1 rounded-lg text-[10px] font-bold tracking-wide uppercase shrink-0"
                  style={{
                    backgroundColor: resolvedTokens.accentHex,
                    color: resolvedTokens.accentTextHex,
                  }}
                >
                  Active 3D
                </span>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
