export type Design3ToneOption = {
  id: string;
  label: string;
  swatch: string;
};

export const design3BackgroundOptions: Design3ToneOption[] = [
  { id: 'porcelain', label: 'Porcelain', swatch: '#e9e7e1' },
  { id: 'oat', label: 'Oat', swatch: '#d8d2c8' },
  { id: 'sage', label: 'Sage', swatch: '#b8c2b3' },
  { id: 'stone', label: 'Stone', swatch: '#77746e' },
  { id: 'charcoal', label: 'Charcoal', swatch: '#343638' },
];

export const design3SurfaceOptions: Design3ToneOption[] = [
  { id: 'ivory', label: 'Ivory', swatch: '#f8f6f0' },
  { id: 'mist', label: 'Mist', swatch: '#e8e5de' },
  { id: 'taupe', label: 'Taupe', swatch: '#c9c1b5' },
  { id: 'slate', label: 'Slate', swatch: '#777c78' },
  { id: 'graphite', label: 'Graphite', swatch: '#44484a' },
];
