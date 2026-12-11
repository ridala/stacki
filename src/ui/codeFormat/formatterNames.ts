// Formatters by the names their own tools use, for Settings and the notices (docs/formatting.md).
// i18n-ignore-file: tool names, spelled as the tools spell them.

import type { OtherFormatter } from '../../../shared/properties/formatting/formattingTypes';

export function otherFormatterLabel(name: OtherFormatter): string {
  return name === 'dprint' ? 'dprint' : 'Deno';
}
