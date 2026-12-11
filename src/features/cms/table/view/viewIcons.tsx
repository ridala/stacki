// The view bar's icons, each from the central icon set (src/ui/central), as Airtable's toolbar reads: columns for
// the fields menu, an eye for shown fields, stacked rows for grouping, a vertical expand for row height.
// Icons the app already names (Icons.tsx) are reused where they say the same thing.
import { centralIcon } from '../../../../ui/central/CentralIcon';
import { columns as centralColumns, sectionRows as centralSectionRows } from '../../../../ui/central/centralGeometry';

export const FieldsIcon = /* @__PURE__ */ centralIcon(centralColumns);
export const GroupIcon = /* @__PURE__ */ centralIcon(centralSectionRows);
