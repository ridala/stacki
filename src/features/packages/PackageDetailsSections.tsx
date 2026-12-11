// The first three sections of a package's details window (PackageDetailsDialog.tsx): About, Versions and Security.
// Plain words, short lines, versions in the app's mono; nothing draws a border. Every fact is read from the row the
// host sent; nothing here asks the registry.
import type { PackageRow as Row, PackageUse } from '../../../shared/properties/packages/packagesContract';
import type { Translator } from '../../lib/i18n/localeContext';
import { useTranslate } from '../../lib/i18n/useTranslate';
import { centralIcon } from '../../ui/central/CentralIcon';
import { server as centralServer } from '../../ui/central/centralGeometry';
import { FileTypeIcon } from '../../ui/ElementIcons';
import { PlugIcon, TerminalIcon } from '../../ui/Icons';
import { GLOSSARY_KEYS, USE_KEYS } from './packagesText';
import { plainDescription } from './plainDescription';
import { HoverTip } from './StatusMark';
const ServerIcon = centralIcon(centralServer, 12);

/** A row's plain-words purpose: Stacki's translated glossary first, else the package's own text, stripped. */
export function purposeOf(translate: Translator, row: Row): { readonly text: string; readonly own: boolean } | undefined {
  if (row.glossary !== undefined) {
    return { text: translate(GLOSSARY_KEYS[row.glossary]), own: false };
  }
  const text = plainDescription(row.description);
  return text === undefined ? undefined : { text, own: true };
}

export type Verdict = 'not-installed' | 'up-to-date' | 'small' | 'major' | 'not-checked' | 'failed' | 'private';

/** The one-line verdict under the versions: not installed first, then what the update check said. */
export function versionVerdict(row: Pick<Row, 'installed' | 'latest'>): Verdict {
  if (row.installed === undefined) {
    return 'not-installed';
  }
  switch (row.latest.kind) {
    case 'checked':
      switch (row.latest.update) {
        case 'small':
          return 'small';
        case 'major':
          return 'major';
        case 'none':
        case 'unknown':
          return 'up-to-date';
        default: {
          const exhaustive: never = row.latest.update;
          return exhaustive;
        }
      }
    case 'not-checked':
      return 'not-checked';
    case 'failed':
      return 'failed';
    case 'private':
      return 'private';
    default: {
      const exhaustive: never = row.latest;
      return exhaustive;
    }
  }
}

/**
 * What the package is for: Stacki's translated words first; else its README's opening paragraph, once the registry was
 * asked (richer than the one-line description, and never shown beside it); else its own description.
 */
export function AboutSection({ row, readme }: { readonly row: Row; readonly readme: string | undefined }) {
  const translate = useTranslate();
  const known = purposeOf(translate, row);
  const purpose = known !== undefined && !known.own ? known : readme !== undefined ? { text: readme, own: true } : known;
  return (
    <>
      {purpose === undefined ? (
        <span className="packages-uses">{translate('packages.details.noDescription')}</span>
      ) : (
        <HoverTip title={purpose.own ? translate('packages.ownDescription') : undefined} className="packages-details-purpose-wrap">
          <span className="packages-details-purpose" data-own={purpose.own ? 'true' : 'false'}>
            {purpose.text}
          </span>
        </HoverTip>
      )}
      <UseChips uses={row.uses} />
    </>
  );
}

/** What the package is found doing, as small chips with the matching icon; "No direct use found" when nothing. */
function UseChips({ uses }: { readonly uses: Row['uses'] }) {
  const translate = useTranslate();
  if (uses.length === 0) {
    return <span className="packages-uses">{translate('packages.noUse')}</span>;
  }
  return (
    <div className="packages-chips" data-uses="">
      {uses.map((use) => (
        <span key={use} className="packages-use-chip" data-use={use}>
          <UseIcon use={use} />
          <span className="packages-chip-name">{translate(USE_KEYS[use])}</span>
        </span>
      ))}
    </div>
  );
}

function UseIcon({ use }: { readonly use: PackageUse }) {
  switch (use) {
    case 'astro':
      return <FileTypeIcon name="page.astro" size={12} />;
    case 'integration':
      return <PlugIcon size={12} />;
    case 'adapter':
      return <ServerIcon size={12} />;
    case 'config':
      return <FileTypeIcon name="astro.config.mjs" size={12} />;
    case 'code':
      return <FileTypeIcon name="code.ts" size={12} />;
    case 'styles':
      return <FileTypeIcon name="styles.css" size={12} />;
    case 'scripts':
      return <TerminalIcon size={12} />;
    default: {
      const exhaustive: never = use;
      return exhaustive;
    }
  }
}
