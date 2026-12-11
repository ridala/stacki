import { centralIcon } from '../../../ui/central/CentralIcon';
import { add as centralAdd, chevronDown as centralChevronDown } from '../../../ui/central/centralGeometry';
import type { CSSProperties, ReactNode } from 'react';

export const ChevronIcon = centralIcon(centralChevronDown);

export const PlusIcon = centralIcon(centralAdd);

export function MenuItem({ label, icon, selected, onClick }: { label: string; icon?: ReactNode; selected: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      className={`embed-editor_display-menu-item ${selected ? 'is-selected' : ''}`}
      onClick={onClick}
    >
      {icon === undefined ? undefined : (
        <span className="embed-editor_display-menu-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      {label}
    </button>
  );
}

/** A tooltip's arrow, `arrowRight` pixels from its right edge. */
export function tooltipArrowStyle(arrowRight: number): CSSProperties & { readonly '--tip-arrow-right': string } {
  return { '--tip-arrow-right': `${arrowRight}px` };
}
