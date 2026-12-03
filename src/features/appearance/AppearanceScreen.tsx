import React, { useState } from 'react';
import { ArrowLeft, Check, Droplets, Circle, Sun, Moon } from 'lucide-react';
import {
  APPEARANCE_BACKGROUND_TONES,
  APPEARANCE_FOREGROUND_TONES,
  type AppAppearance,
  type AppSettings,
  type AppearanceBackgroundTone,
  type AppearanceForegroundTone,
} from '../../types/settings';

interface AppearanceScreenProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onBack: () => void;
}

const titleClass = 'text-sm font-semibold';
const sectionClass = 'rounded-2xl border border-slate-200 dark:border-slate-700 bg-white/75 dark:bg-slate-900/65 p-4 space-y-3';

export const AppearanceScreen: React.FC<AppearanceScreenProps> = ({ settings, onUpdateSettings, onBack }) => {
  const appearance = settings.appearance;
  const mode = settings.theme;
  const [editingMode, setEditingMode] = useState(mode);
  const palette = appearance[editingMode];
  const updateAppearance = (patch: Partial<AppAppearance>) => {
    onUpdateSettings({ appearance: { ...appearance, ...patch } });
  };
  const updatePalette = (patch: { background?: AppearanceBackgroundTone; foreground?: AppearanceForegroundTone }) => {
    updateAppearance({ [editingMode]: { ...palette, ...patch } });
  };

  return (
    <div className="h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-0 bg-slate-50 dark:bg-slate-950" data-testid="profile-appearance-screen">
      <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-[10mm] pb-5 md:py-7 space-y-4">
        <div>
          <button type="button" onClick={onBack} className="mb-2 min-h-[36px] px-1 text-sm font-medium text-slate-600 dark:text-slate-400 flex items-center gap-2">
            <ArrowLeft className="w-4 h-4" /> Back to My Profile
          </button>
          <h1 className="text-xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">Appearance</h1>
          <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">Customize the app surfaces outside the Live Map. Settings are saved on this device.</p>
        </div>

        <section className={sectionClass}>
          <div className="flex items-center justify-between gap-3">
            <div><h2 className={titleClass}>Palette editor</h2><p className="text-xs text-slate-500 dark:text-slate-400 mt-1">The existing Light / Dark setting selects which palette is active.</p></div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 dark:bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">{editingMode === 'light' ? <Sun className="w-3.5 h-3.5"/> : <Moon className="w-3.5 h-3.5"/>}{editingMode === 'light' ? 'Editing Light' : 'Editing Dark'}</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" aria-pressed={editingMode === 'light'} onClick={() => setEditingMode('light')} className="min-h-11 rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200"><Sun className="w-4 h-4"/> Edit Light palette {editingMode === 'light' && <Check className="w-4 h-4"/>}</button>
            <button type="button" aria-pressed={editingMode === 'dark'} onClick={() => setEditingMode('dark')} className="min-h-11 rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200"><Moon className="w-4 h-4"/> Edit Dark palette {editingMode === 'dark' && <Check className="w-4 h-4"/>}</button>
          </div>
        </section>

        <section className={sectionClass}>
          <div className="flex items-center gap-2"><Droplets className="w-4 h-4 text-blue-600"/><h2 className={titleClass}>Material</h2></div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" aria-pressed={appearance.material === 'neumorphism'} onClick={() => updateAppearance({ material: 'neumorphism' })} className="min-h-12 rounded-xl border border-slate-200 dark:border-slate-700 p-3 text-left"><span className="block text-xs font-semibold text-slate-900 dark:text-white">Soft Neumorphism</span><span className="block mt-1 text-[11px] text-slate-500 dark:text-slate-400">Soft raised and inset surfaces</span></button>
            <button type="button" aria-pressed={appearance.material === 'liquid-glass'} onClick={() => updateAppearance({ material: 'liquid-glass' })} className="min-h-12 rounded-xl border border-slate-200 dark:border-slate-700 p-3 text-left"><span className="block text-xs font-semibold text-slate-900 dark:text-white">Liquid Glass</span><span className="block mt-1 text-[11px] text-slate-500 dark:text-slate-400">Translucent, blurred surfaces</span></button>
          </div>
        </section>

        <section className={sectionClass}>
          <div className="flex items-center gap-2"><Circle className="w-4 h-4 text-blue-600"/><h2 className={titleClass}>Shape</h2></div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" aria-pressed={appearance.shape === 'rounded'} onClick={() => updateAppearance({ shape: 'rounded' })} className="min-h-11 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100">Rounded</button>
            <button type="button" aria-pressed={appearance.shape === 'oval'} onClick={() => updateAppearance({ shape: 'oval' })} className="min-h-11 rounded-full border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100">Oval</button>
          </div>
        </section>

        <section className={sectionClass}>
          <div><h2 className={titleClass}>Background tone</h2><p className="text-xs text-slate-500 dark:text-slate-400 mt-1">Changes only the {editingMode} palette.</p></div>
          <div className="grid grid-cols-5 gap-2">
            {(Object.entries(APPEARANCE_BACKGROUND_TONES) as [AppearanceBackgroundTone, {label:string;color:string}][]).map(([key,tone]) => (
              <button key={key} type="button" aria-pressed={palette.background === key} onClick={() => updatePalette({ background: key })} className="flex flex-col items-center gap-2 rounded-xl p-2 border border-slate-200 dark:border-slate-700" aria-label={tone.label}>
                <span className="w-8 h-8 rounded-full border border-black/10" style={{backgroundColor:tone.color}}>{palette.background === key && <Check className="w-4 h-4 m-auto mt-1.5 text-black/70"/>}</span>
                <span className="text-[10px] text-slate-600 dark:text-slate-300">{tone.label}</span>
              </button>
            ))}
          </div>
        </section>

        <section className={sectionClass}>
          <div><h2 className={titleClass}>Foreground tone</h2><p className="text-xs text-slate-500 dark:text-slate-400 mt-1">Selects the main card and surface colour for {editingMode} mode.</p></div>
          <div className="grid grid-cols-5 gap-2">
            {(Object.entries(APPEARANCE_FOREGROUND_TONES) as [AppearanceForegroundTone, {label:string;color:string}][]).map(([key,tone]) => (
              <button key={key} type="button" aria-pressed={palette.foreground === key} onClick={() => updatePalette({ foreground: key })} className="flex flex-col items-center gap-2 rounded-xl p-2 border border-slate-200 dark:border-slate-700" aria-label={tone.label}>
                <span className="w-8 h-8 rounded-full border border-black/10" style={{backgroundColor:tone.color}}>{palette.foreground === key && <Check className="w-4 h-4 m-auto mt-1.5 text-black/70"/>}</span>
                <span className="text-[10px] text-slate-600 dark:text-slate-300">{tone.label}</span>
              </button>
            ))}
          </div>
        </section>

        <div className="rounded-2xl border border-slate-200 dark:border-slate-700 p-3 text-xs text-slate-500 dark:text-slate-400">Your Light and Dark palettes are stored separately. Switching the existing app mode changes the active palette without resetting either one. Live Map styling is not affected.</div>
      </div>
    </div>
  );
};
