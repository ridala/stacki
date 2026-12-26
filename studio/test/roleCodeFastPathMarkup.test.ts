// Goal: the typing shortcut never misclassifies edits around raw text, embedded styles and sensitive attributes.
// Method: compare every shortcut answer with a fresh compiler reading after each hostile edit.
import { test } from 'node:test';
import { assertShortcutMatchesCompiler } from './roleCodeFastPathHarness';

test('typing near script and style boundaries agrees with the full reading', async () => {
  await assertShortcutMatchesCompiler(`<div class="c">text</div>\n<script>let s = 'q';</script>\n<style>\n.a { color: red; }\n</style>\n<p>tail</p>\n`);
});

test('typing near quoted entities, frame content and form attributes agrees with the full reading', async () => {
  await assertShortcutMatchesCompiler(
    `<p>-</p>\n<p>a b</p>\n<img alt="p &quot;q&quot;" src="/i.png">\n<iframe srcdoc="x"></iframe><meta content="m"><form action="/f"></form>\n`,
  );
});
