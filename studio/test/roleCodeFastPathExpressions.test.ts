// Goal: the typing shortcut never misclassifies edits around frontmatter, component props and template expressions.
// Method: compare every shortcut answer with a fresh compiler reading after each hostile edit.
import { test } from 'node:test';
import { assertShortcutMatchesCompiler } from './roleCodeFastPathHarness';

test('typing near frontmatter, event attributes and conditional markup agrees with the full reading', async () => {
  await assertShortcutMatchesCompiler(
    `---\nconst a = 'one';\n// x\n---\n<L>\n<p title="t u" data-n=2 lang='en'>Hi - there</p>\n{a && <b>it's {a} ok</b>}\n<a href="/x" onclick="y">go</a>\n</L>\n`,
  );
});

test('typing near component spreads, raw content and nested expressions agrees with the full reading', async () => {
  await assertShortcutMatchesCompiler(
    `---\nimport C from './C.astro';\n---\n<C label="v" set:html="w" {...r} n={1} />\n<textarea>word</textarea><!-- note -->\n<div is:raw>raw</div><table> t </table>\n{list.map((i) => (<li title="li">row {i}</li>))}\n<svg><title>s</title></svg><title>d</title>\n`,
  );
});
