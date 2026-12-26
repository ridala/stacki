// Goal: verify the client role sees the same decision with and without the typing shortcut.
// Method: compare the two guards on named edits, exercise a burst of typing and force the compiler
// through repeated large pages. The companion suites compare generated edits with the full syntax tree.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CodeGuard } from '../src/features/roles/codeGuard';
import { readPageCode } from '../src/features/roles/codeMarkup';
import { DEFAULT_PROJECT_ROLES, roleViewOf } from '../vendor/stacki/shared/properties/projectRoles';

const CLIENT = roleViewOf(DEFAULT_PROJECT_ROLES, 'client');

async function guards(context: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'studio-code-fast-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  return { quick: new CodeGuard(root), full: new CodeGuard(root, undefined, 'full-only') };
}

const verdict = (guard: CodeGuard, before: string, after: string) =>
  guard.assertAllowed(CLIENT, { file: 'src/pages/index.astro', before, after }).then(
    () => 'allowed',
    () => 'refused',
  );

test('with and without the shortcut the check gives one verdict', async (context) => {
  const { quick, full } = await guards(context);
  const page = `---\nconst a = 'one';\nconst b = make('two');\n---\n<main>\n<p title="t">Hello</p>\n<a href="/x">go</a>\n{a && <b>yes</b>}\n<p data-x=y>z</p>\n<style>\n.a { color: red; }\n</style>\n</main>\n`;
  const changes: readonly (readonly [string, string])[] = [
    ['Hello', 'Hello there, "friend" - it\'s (fine)!'],
    ['title="t"', 'title="t and more"'],
    ['title="t"', 'title="t" onclick="x()"'],
    ['href="/x"', 'href="javascript:x()"'],
    ['href="/x"', 'href="/y"'],
    ['data-x=y', 'data-x=y onload=z'],
    ["const a = 'one';", "const a = 'one two';"],
    ["const a = 'one';", "const a = 'one' + process.env.X;"],
    ["const a = 'one';", "const a = 'one';\nconst c = process;"],
    ["make('two')", "make('three')"],
    ['<b>yes</b>', '<b>yes indeed</b>'],
    ['a && ', 'process && '],
    ['color: red', 'color: blue'],
    ['color: red; }', 'color: red; }\n</style><script>x()</script><style>'],
    ['<main>', '<main>{process.env.X}'],
    ['<p title', '<script>x()</script><p title'],
  ];
  for (const [from, to] of changes) {
    const after = page.replace(from, to);
    assert.notEqual(after, page, from);
    assert.equal(await verdict(quick, page, after), await verdict(full, page, after), `${from} -> ${to}`);
  }
});

test('a long burst of typing stays on the shortcut and the next new code is still refused', async (context) => {
  const { quick } = await guards(context);
  let source = '---\n---\n<main>\n<p>Start</p>\n</main>\n';
  const typed = ' and then some more words, "quoted" & (listed): done.'.repeat(4);
  for (const character of typed) {
    const after = source.replace('</p>', `${character}</p>`);
    assert.equal(await verdict(quick, source, after), 'allowed');
    source = after;
  }
  assert.equal(await verdict(quick, source, source.replace('</p>', '{process.env.X}</p>')), 'refused');
});

test('the compiler keeps working through many readings of a large page', async () => {
  // Without being started afresh it ran out of memory within a few dozen readings of a page this size.
  const body = Array.from({ length: 600 }, (_, i) => `<section class="s${i}"><h2>Title ${i}</h2>{items.map((item) => (<a href={item.url}>x</a>))}</section>`);
  const source = `---\nconst items = [];\n---\n${body.join('\n')}\n`;
  for (let reading = 0; reading < 40; reading++) {
    const page = await readPageCode(`${source}<p>${reading}</p>\n`);
    assert.equal(page.units.length, 1_200);
  }
});
