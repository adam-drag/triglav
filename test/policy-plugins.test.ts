import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_PLUGIN_CHARS, MAX_PLUGINS, policyPluginsFor } from '../src/policy-plugins.ts';

function plugin(dir: string, name: string, manifest: unknown, files: Record<string, string> = { 'rules.md': 'Keep PRs small.' }) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, 'plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, name, f), t);
}
const fresh = () => mkdtempSync(join(tmpdir(), 'plugins-'));

describe('policyPluginsFor', () => {
  it('returns nothing without a folder, or with a missing one', () => {
    expect(policyPluginsFor('/home/a/manufacturing', undefined)).toEqual([]);
    expect(policyPluginsFor('/home/a/manufacturing', '/nonexistent/plugins')).toEqual([]);
  });

  it('matches the last folder of the repo path, with * wildcards, and reads the markdown in name order', () => {
    const dir = fresh();
    plugin(dir, 'mitti', { description: 'Mitti review', repos: ['manufacturing', 'srv-*'] }, { 'b.md': 'Second', 'a.md': 'First', 'notes.txt': 'ignored' });
    expect(policyPluginsFor('/home/a/workspace/manufacturing/', dir)).toEqual([{ plugin: 'mitti', description: 'Mitti review', text: 'First\n\nSecond' }]);
    expect(policyPluginsFor('/home/a/srv-tools-code-review', dir)).toHaveLength(1);
    expect(policyPluginsFor('/home/a/triglav', dir)).toEqual([]);
    expect(policyPluginsFor('/home/a/my-manufacturing-x', dir)).toEqual([]);
  });

  it('"*" applies to every repository', () => {
    const dir = fresh();
    plugin(dir, 'all', { repos: ['*'] });
    expect(policyPluginsFor('/x/anything', dir).map((p) => p.plugin)).toEqual(['all']);
  });

  it('skips a bad manifest, a plugin without text and a link, and keeps the others', () => {
    const dir = fresh();
    plugin(dir, 'broken', '{not json');
    plugin(dir, 'empty', { repos: ['*'] }, {});
    plugin(dir, 'good', { repos: ['*'] });
    const outside = fresh();
    plugin(outside, 'linked', { repos: ['*'] });
    symlinkSync(join(outside, 'linked'), join(dir, 'linked'));
    expect(policyPluginsFor('/x/r', dir).map((p) => p.plugin)).toEqual(['good']);
  });

  it('cuts long text and caps the number of plugins', () => {
    const dir = fresh();
    plugin(dir, 'long', { repos: ['*'] }, { 'a.md': 'x'.repeat(MAX_PLUGIN_CHARS + 50) });
    expect(policyPluginsFor('/x/r', dir)[0]!.text).toContain('[cut:');
    for (let i = 0; i < MAX_PLUGINS + 2; i++) plugin(dir, `p${i}`, { repos: ['*'] });
    expect(policyPluginsFor('/x/r', dir)).toHaveLength(MAX_PLUGINS);
  });
});
