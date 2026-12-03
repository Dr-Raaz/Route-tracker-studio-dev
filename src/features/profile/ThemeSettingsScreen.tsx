import React from 'react';
import { ArrowLeft, Check, Moon, Palette, Sun } from 'lucide-react';
import type { AppSettings, Design3Background, Design3Surface, VisualTheme } from '../../types/settings';
import { design3BackgroundOptions, design3SurfaceOptions } from '../designDemo/design3Theme';

interface ThemeSettingsScreenProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onBack: () => void;
}

export const ThemeSettingsScreen: React.FC<ThemeSettingsScreenProps> = ({ settings, onUpdateSettings, onBack }) => {
  const visualTheme: VisualTheme = settings.visualTheme ?? 'liquid-glass';
  const background: Design3Background = settings.design3Background ?? 'porcelain';
  const surface: Design3Surface = settings.design3Surface ?? 'ivory';

  return (
    <div className="h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-0 bg-slate-50 dark:bg-slate-950" data-testid="profile-theme-screen">
      <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[10mm] pb-5 md:py-7 space-y-4">
        <div>
          <button type="button" onClick={onBack} className="mb-2 min-h-[36px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 flex items-center gap-2">
            <ArrowLeft className="w-4 h-4" /> Back to My Profile
          </button>
          <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">Theme</h1>
          <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">Choose the visual style for the app. The Live Map keeps its existing design.</p>
        </div>

        <section className="rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-3">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">App visual theme</h2>
          <button type="button" aria-pressed={visualTheme === 'liquid-glass'} onClick={() => onUpdateSettings({ visualTheme: 'liquid-glass' })} className="w-full flex items-center gap-3 rounded-2xl border border-slate-200 dark:border-slate-700 p-3 text-left">
            <span className="grid h-10 w-10 place-items-center rounded-xl bg-slate-100/80 dark:bg-slate-800/80"><Moon className="h-5 w-5 text-slate-600 dark:text-slate-300"/></span>
            <span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-slate-900 dark:text-white">Liquid Glass</span><span className="block mt-1 text-xs text-slate-500 dark:text-slate-400">Keep the original Wayline glass interface</span></span>
            {visualTheme === 'liquid-glass' && <Check className="h-5 w-5 text-blue-600"/>}
          </button>
          <button type="button" aria-pressed={visualTheme === '3d'} onClick={() => onUpdateSettings({ visualTheme: '3d' })} className="w-full flex items-center gap-3 rounded-2xl border border-slate-200 dark:border-slate-700 p-3 text-left">
            <span className="grid h-10 w-10 place-items-center rounded-xl bg-slate-100/80 dark:bg-slate-800/80"><Palette className="h-5 w-5 text-slate-600 dark:text-slate-300"/></span>
            <span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-slate-900 dark:text-white">3D Theme</span><span className="block mt-1 text-xs text-slate-500 dark:text-slate-400">Soft neumorphism, matching the Design-3 demo</span></span>
            {visualTheme === '3d' && <Check className="h-5 w-5 text-blue-600"/>}
          </button>
        </section>

        {visualTheme === '3d' && (
          <section className="rounded-3xl bg-white/75 dark:bg-slate-950/70 backdrop-blur-2xl border border-white/70 dark:border-white/10 shadow-lg p-4 space-y-4" aria-label="3D theme colours">
            <div><h2 className="text-sm font-semibold text-slate-900 dark:text-white">3D Theme colours</h2><p className="mt-1 text-xs text-slate-500 dark:text-slate-400">These are the exact background and foreground palettes from Design-3.</p></div>
            <div className="wayline-3d-production-tone-group">
              <span className="wayline-3d-production-tone-label">BACKGROUND</span>
              {design3BackgroundOptions.map((option) => (
                <button key={option.id} type="button" title={option.label} aria-label={`Background ${option.label}`} aria-pressed={background === option.id} onClick={() => onUpdateSettings({ design3Background: option.id as Design3Background })} className={`wayline-3d-production-tone-swatch ${background === option.id ? 'is-active' : ''}`} style={{ backgroundColor: option.swatch }} />
              ))}
            </div>
            <div className="wayline-3d-production-tone-group">
              <span className="wayline-3d-production-tone-label">FOREGROUND</span>
              {design3SurfaceOptions.map((option) => (
                <button key={option.id} type="button" title={option.label} aria-label={`Foreground ${option.label}`} aria-pressed={surface === option.id} onClick={() => onUpdateSettings({ design3Surface: option.id as Design3Surface })} className={`wayline-3d-production-tone-swatch ${surface === option.id ? 'is-active' : ''}`} style={{ backgroundColor: option.swatch }} />
              ))}
            </div>
          </section>
        )}
        <p className="px-1 text-xs text-slate-500 dark:text-slate-400">Your selected theme and 3D colours are saved locally on this device. The existing Light / Dark map setting is unchanged.</p>
      </div>
    </div>
  );
};
