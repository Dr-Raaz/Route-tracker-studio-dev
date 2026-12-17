export type DiscoverFeatureId = 'group-ride';

export interface DiscoverFeatureDescriptor {
  id: DiscoverFeatureId;
  title: string;
  subtitle: string;
  description: string;
  highlights: readonly string[];
  actionLabel: string;
}

/**
 * Extensible feature catalog for the Discover screen.
 * Additional features can be registered here in future phases without
 * redesigning DiscoverScreen.
 */
export const DISCOVER_FEATURES: readonly DiscoverFeatureDescriptor[] = [
  {
    id: 'group-ride',
    title: 'Group Ride',
    subtitle: 'Private convoys · Up to 20 riders',
    description:
      'Coordinate live group journeys on one shared map with leader and sweep roles, convoy status updates, and controlled group access.',
    highlights: [
      'Motorcycle, Car, Bicycle & Walking groups',
      'Leader and sweep coordination with Fuel, Break, Help & SOS',
      'Local-first personal route recording saved on your device',
    ],
    actionLabel: 'Open Group Ride',
  },
] as const;
