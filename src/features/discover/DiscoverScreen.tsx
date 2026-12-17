import React from 'react';
import { ArrowRight, Compass, Route, UsersRound } from 'lucide-react';
import { DISCOVER_FEATURES, type DiscoverFeatureId } from './discoverCatalog';

interface DiscoverScreenProps {
  onOpenFeature: (featureId: DiscoverFeatureId) => void;
}

function renderFeatureIcon(featureId: DiscoverFeatureId) {
  switch (featureId) {
    case 'group-ride':
      return <UsersRound className="w-6 h-6" />;
    default:
      return <Compass className="w-6 h-6" />;
  }
}

export const DiscoverScreen: React.FC<DiscoverScreenProps> = ({ onOpenFeature }) => {
  return (
    <div
      className="w3d-screen h-full w-full overflow-y-auto pb-[calc(66px+28px+env(safe-area-inset-bottom,0px))] md:pb-8 bg-gradient-to-br from-slate-100 via-slate-50 to-blue-50 dark:from-slate-950 dark:via-slate-950 dark:to-blue-950/30"
      data-testid="discover-screen"
    >
      <div className="max-w-5xl mx-auto px-3 sm:px-6 pt-[calc(10mm+12px)] pb-5 md:py-8 space-y-5 sm:space-y-7">
        <header className="space-y-1.5">
          <div className="flex items-center gap-2 text-xs font-medium text-blue-600 dark:text-blue-400 w3d-accent-on-canvas">
            <Compass className="w-4 h-4 shrink-0" />
            <span>Explore ChaTrack</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white text-balance">
            Discover
          </h1>
          <p className="w3d-canvas-muted max-w-2xl text-sm text-slate-600 dark:text-slate-400">
            New navigation experiences built around the ChaTrack map and local-first journey engine.
          </p>
        </header>

        <section aria-label="Available features" className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {DISCOVER_FEATURES.map((feature) => (
            <article
              key={feature.id}
              className="w3d-card rounded-3xl border border-white/80 dark:border-white/10 bg-white/85 dark:bg-slate-900/85 backdrop-blur-xl shadow-[0_10px_30px_rgba(15,23,42,0.06)] p-5 sm:p-6 flex flex-col justify-between gap-5"
              data-testid={`discover-feature-${feature.id}`}
            >
              <div className="space-y-4">
                <div className="flex items-start gap-4">
                  <div className="w3d-surface-secondary w-12 h-12 rounded-2xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200/70 dark:border-blue-800/50 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
                    {renderFeatureIcon(feature.id)}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <h2 className="text-lg sm:text-xl font-bold tracking-tight text-slate-900 dark:text-white">
                      {feature.title}
                    </h2>
                    <p className="w3d-muted text-xs font-medium text-slate-500 dark:text-slate-400">
                      {feature.subtitle}
                    </p>
                  </div>
                </div>

                <p className="w3d-muted text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                  {feature.description}
                </p>

                <ul className="space-y-2 border-t border-slate-200/70 dark:border-slate-800 w3d-divider-top pt-3.5 text-xs sm:text-sm text-slate-700 dark:text-slate-300">
                  {feature.highlights.map((item) => (
                    <li key={item} className="flex items-start gap-2.5">
                      <Route className="w-4 h-4 mt-0.5 text-blue-600 dark:text-blue-400 shrink-0" />
                      <span className="w3d-muted">{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => onOpenFeature(feature.id)}
                  className="w3d-btn-primary w-full sm:w-auto min-h-[44px] px-5 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 active:scale-[0.98] text-white text-sm font-semibold shadow-sm transition-all inline-flex items-center justify-center gap-2 whitespace-nowrap"
                  data-testid={`open-feature-${feature.id}-btn`}
                >
                  <span>{feature.actionLabel}</span>
                  <ArrowRight className="w-4 h-4 shrink-0" />
                </button>
              </div>
            </article>
          ))}
        </section>
      </div>
    </div>
  );
};
