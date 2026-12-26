// Goal: every typing shortcut answer must agree with the full compiler reading of the edited page.
// Method: try insertions and deletions at every offset, comparing code units, errors, frontmatter
// and the markup outside style edits. Each suite owns its pages so Node can run independent compiler
// instances in parallel without sharing the compiler's mutable state.
import assert from 'node:assert/strict';
import { InertEdits } from '../src/features/roles/codeInert';
import { markupBesideStyles, readPageCode } from '../src/features/roles/codeMarkup';

const INSERTS: readonly string[] = [
  'a',
  ' ',
  'on',
  '=',
  '"',
  "'",
  '-',
  '--',
  '---\n',
  '\n---\n',
  '/',
  '//',
  '/*',
  '*/',
  '>',
  '<',
  '<i ',
  '{',
  '}',
  '`',
  '\\',
  '&',
  ';',
  ':',
  '!',
  '?',
  '#',
  '$',
  '(',
  ')',
  '\n',
  ' onclick=x ',
  '" onclick="x',
  "' onload='x",
  'script',
  'javascript:',
  'set:html=x ',
  '| process.env',
];
const REMOVALS: readonly number[] = [1, 2, 3, 7];

interface Edit {
  readonly before: string;
  readonly after: string;
}

function* edits(page: string): Generator<Edit> {
  for (let at = 0; at <= page.length; at++) {
    for (const insert of INSERTS) {
      yield { before: page, after: page.slice(0, at) + insert + page.slice(at) };
    }
    for (const length of REMOVALS) {
      if (at + length <= page.length) {
        yield { before: page, after: page.slice(0, at) + page.slice(at + length) };
      }
    }
    yield { before: page, after: `${page.slice(0, at)}z${page.slice(at + 1)}` };
  }
}

async function codeOf(source: string) {
  const page = await readPageCode(source);
  return { keys: page.units.map((unit) => unit.key), frontmatter: page.frontmatter, errors: page.errors };
}

export async function assertShortcutMatchesCompiler(page: string): Promise<void> {
  const inert = new InertEdits();
  const counts = { markup: 0, style: 0, frontmatter: 0, total: 0 };
  // Every candidate starts from this same page. Compile the unchanged side once for all comparisons.
  const full = await codeOf(page);
  const originalMarkup = await markupBesideStyles(page);
  for (const edit of edits(page)) {
    if (edit.after === edit.before) {
      continue;
    }
    counts.total++;
    const answer = await inert.read(edit.before, edit.after);
    if (answer === undefined) {
      continue;
    }
    counts[answer.kind]++;
    const next = await codeOf(edit.after);
    const shown = `${answer.kind}: ${JSON.stringify(edit.after)}`;
    assert.deepEqual(next.keys, full.keys, shown);
    assert.ok(next.errors <= full.errors, shown);
    if (answer.kind === 'frontmatter') {
      assert.equal(answer.before.trim(), full.frontmatter.trim(), shown);
      assert.equal(answer.after.trim(), next.frontmatter.trim(), shown);
    } else {
      assert.equal(next.frontmatter, full.frontmatter, shown);
    }
    if (answer.kind === 'style') {
      assert.equal(await markupBesideStyles(edit.after), originalMarkup, shown);
    }
  }
  // The comparison means something only if the shortcut answers a good share of these.
  assert.ok(counts.markup > 100, JSON.stringify(counts));
}
