import React from 'react';
import { Bike, Car, Footprints, Compass } from 'lucide-react';
import type { GroupRideTransportCategory } from './groupRideTypes';

interface GroupRideTransportIconProps {
  category: GroupRideTransportCategory;
  className?: string;
}

/**
 * Custom crisp SVG silhouette for Motorcycle (not bundled in lucide-react v0.546)
 * paired with native lucide icons for Car, Bicycle, and Walking group.
 */
export const GroupRideTransportIcon: React.FC<GroupRideTransportIconProps> = ({
  category,
  className = 'w-5 h-5',
}) => {
  switch (category) {
    case 'motorcycle':
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.9}
          strokeLinecap="round"
          strokeLinejoin="round"
          className={className}
          aria-hidden="true"
        >
          <circle cx="5.5" cy="17" r="3" />
          <circle cx="18.5" cy="17" r="3" />
          <path d="M8.5 17h4.5l2.5-6h2.5" />
          <path d="M5.5 17l3-5.5h4.5l-2 5.5" />
          <path d="M13 8.5h3.5l1.5 2.5" />
        </svg>
      );
    case 'car':
      return <Car className={className} aria-hidden="true" />;
    case 'bicycle':
      return <Bike className={className} aria-hidden="true" />;
    case 'walking':
      return <Footprints className={className} aria-hidden="true" />;
    default:
      return <Compass className={className} aria-hidden="true" />;
  }
};
