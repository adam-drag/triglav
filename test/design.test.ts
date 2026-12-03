import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applyOps, blockDiff, checkDoc, describeRevision, designMarkdown, parseDesign, type Doc } from '../src/design.ts';
import { cardText, ImportSchema } from '../src/initiatives.ts';

const fixture = JSON.parse(readFileSync(new URL('../e2e/fixtures/public-template-pages.json', import.meta.url), 'utf8'));

const card = (id: string, extra: Record<string, unknown> = {}) => ({
  kind: 'card', id, title: `Card ${id}`, repo: 'app', wave: 'W-1', deps: [], goal: 'g', scope: [], out: [], accept: [], verify: [], traps: [], safety: [], dod: [], gates: [], ...extra,
});
const small = (): Doc =>
  checkDoc({
    format: 1,
    title: 'Small',
    blocks: [
      { kind: 'decision', id: 'D1', title: 'One', body: 'b1' },
      { kind: 'decision', id: 'D2', title: 'Two', body: 'b2' },
      { kind: 'open', id: 'O-host', title: 'Host', body: 'which host' },
      { kind: 'wave', id: 'W-1', title: 'Wave 1', when: 'now', jobs: ['a', 'b'] },
      card('a'),
      card('b', { deps: ['a'], gates: [{ kind: 'merged', job: 'a' }, { kind: 'decision', ref: 'O-host' }] }),
    ],
  });

describe('the public-template-pages fixture', () => {
  it('imports at version 17 with its source, and D1 to D16 carry the numbering and titles of description.md', () => {
    const imp = ImportSchema.parse(fixture);
    expect(imp.version).toBe(17);
    expect(imp.source).toMatch(/ai-plans.*66a76a0/);
    const doc = checkDoc(imp.doc);
    const decisions = doc.blocks.filter((b) => b.kind === 'decision');
    expect(decisions.map((b) => [b.id, b.title.slice(0, 60)])).toEqual([
      ['D1', "A public page is one built-in template version that staff ex"],
      ['D2', "Evaluation runs only in the visitor's browser, through `runT"],
      ['D3', "Page content reaches the visitor as static files written at "],
      ['D4', "Publishing is gated, and the gate stores the values."],
      ['D5', "In v1 a visitor changes input values only, on the template-p"],
      ['D6', "Print uses the client iframe path (`generatePageHtml` and `c"],
      ['D7', "Datasets, page files and uploaded images are out of v1, and "],
      ['D8', "The public page is its own entry point, outside the app shel"],
      ['D9', "A visitor's value is a MathJS expression over the template's"],
      ['D10', "In v1, Python code and derived formulas are read-only, and t"],
      ['D11', "The public page runs Python in a dedicated Worker and stops "],
      ['D12', "On every input change, a MathJS-only run goes first, then th"],
      ['D13', "The public page is a path on the app host: `/t/<slug>`, with"],
      ['D14', "Analytics on the public page is PostHog with `persistence: '"],
      ['D15', "Step 0 is a go, with a size target added for real networks."],
      ['D16', "Template sharing works like sharing a Claude artifact."],
    ]);
    expect(doc.blocks.filter((b) => b.kind === 'card')).toHaveLength(26);
    expect(doc.blocks.filter((b) => b.kind === 'open').map((b) => b.id)).toEqual([
      'O-launch-set', 'O-gallery', 'O-cta', 'O-error-monitoring', 'O-host', 'O-share-version', 'O-only-you', 'O-who-public', 'O-abuse',
    ]);
  });
});

describe('a design revision', () => {
  it('refuses a deployed gate whose source has no merged gate in the design, and accepts it once one names that source', () => {
    const deployed = { kind: 'deployed', repo: 'app', after: 'a' };
    const withGates = (gates: unknown[]) => ({ ...small(), blocks: small().blocks.map((b) => (b.id === 'b' ? { ...b, gates } : b)) });
    expect(() => checkDoc(withGates([deployed]))).toThrow(/needs the merge commit of a, and only a merged gate naming a records it/);
    expect(() => checkDoc(withGates([{ kind: 'merged', job: 'a' }, deployed]))).not.toThrow();
  });

  it('lets a status write through on a stored design that lacks a merged source, but refuses a revision that newly leaves one', () => {
    const deployed = { kind: 'deployed', repo: 'app', after: 'a' };
    // A design stored before the source rule: parseDesign checks the shape only, as a stored version is read.
    const legacy = parseDesign({ ...small(), blocks: small().blocks.map((b) => (b.id === 'b' ? { ...b, gates: [deployed] } : b)) });
    expect(() => checkDoc(legacy)).toThrow(/needs the merge commit of a/);
    const { doc, changed } = applyOps(legacy, [
      { op: 'update', id: 'D2', set: { body: 'new' } },
      { op: 'add', block: { kind: 'text', id: 'T-status', title: 'Status', body: 'Checked.' } },
    ]);
    expect(changed.sort()).toEqual(['D2', 'T-status']);
    expect(doc.blocks.find((b) => b.id === 'b')).toMatchObject({ gates: [deployed] });
    expect(() => applyOps(small(), [{ op: 'update', id: 'b', set: { gates: [deployed] } }])).toThrow(/needs the merge commit of a/);
    // A second deployed gate on the same card and source is a new gap, even though its key is already in the stored design.
    expect(() => applyOps(legacy, [{ op: 'update', id: 'b', set: { gates: [deployed, deployed] } }])).toThrow(/needs the merge commit of a/);
  });

  it('applies add, update and remove, and names the changed blocks', () => {
    const base = small();
    const { doc, changed, removed } = applyOps(base, [
      { op: 'add', block: { kind: 'decision', id: 'D3', title: 'Three', body: 'b3' } },
      { op: 'update', id: 'O-host', set: { closed: 'The app host. See D3.' } },
      { op: 'update', id: 'D1', set: { body: 'b1' } },
      { op: 'update', id: 'b', set: { gates: [{ kind: 'merged', job: 'a' }] } },
    ]);
    // Added after the last decision, not at the end; an update that sets the same value changes nothing.
    expect(doc.blocks.map((b) => b.id)).toEqual(['D1', 'D2', 'D3', 'O-host', 'W-1', 'a', 'b']);
    expect(changed.sort()).toEqual(['D3', 'O-host', 'b']);
    expect(removed).toEqual([]);
    expect(applyOps(base, [{ op: 'update', id: 'b', set: { deps: [], gates: [] } }, { op: 'update', id: 'W-1', set: { jobs: ['b'] } }, { op: 'remove', id: 'a' }]).removed).toEqual(['a']);
  });

  it('refuses a revision that would break the design, and changes nothing', () => {
    const base = small();
    const before = JSON.stringify(base);
    expect(() => applyOps(base, [{ op: 'remove', id: 'a' }])).toThrow(/refers to a/);
    expect(() => applyOps(base, [{ op: 'add', block: { kind: 'decision', id: 'D1', title: 'x', body: 'y' } }])).toThrow(/already exists/);
    expect(() => applyOps(base, [{ op: 'update', id: 'D1', set: { kind: 'open' } }])).toThrow(/never change/);
    expect(() => applyOps(base, [{ op: 'update', id: 'D9', set: { body: 'x' } }])).toThrow(/no block D9/);
    expect(() => applyOps(base, [{ op: 'add', block: { kind: 'decision', id: 'X1', title: 'x', body: 'y' } }])).toThrow(/not valid/);
    expect(() => applyOps(base, [])).toThrow(/not valid/);
    expect(() => applyOps(base, [{ op: 'update', id: 'D1', set: { script: '<b>' } }])).toThrow(/not valid/);
    expect(JSON.stringify(base)).toBe(before);
  });

  it('describes itself from the operations, block by block', () => {
    const lines = describeRevision(small(), [
      { op: 'add', block: { kind: 'decision', id: 'D3', title: 'Three', body: 'b3' } },
      { op: 'update', id: 'O-host', set: { closed: 'The app host.' } },
      { op: 'update', id: 'D2', set: { body: 'new' } },
    ]);
    expect(lines).toEqual(['Change decision D2 "Two": body.', 'Add decision D3 "Three".', 'Close open decision O-host "Host": The app host.']);
  });

  it('compares blocks by content, not by key order (MySQL JSON reorders keys)', () => {
    const reorder = (v: unknown): unknown => (Array.isArray(v) ? v.map(reorder) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reorder(x)])) : v);
    const base = reorder(small()) as Doc;
    expect(JSON.stringify(base)).not.toBe(JSON.stringify(small()));
    const ops = [{ op: 'update', id: 'D2', set: { body: 'new' } }];
    expect(applyOps(base, ops).changed).toEqual(['D2']);
    expect(describeRevision(base, ops)).toEqual(['Change decision D2 "Two": body.']);
    expect(blockDiff(base, applyOps(base, ops).doc).map((b) => b.id)).toEqual(['D2']);
  });

  it('fits the Confirm card in its column, and says how many changes it left out', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `Change job card c${i} "${'x'.repeat(80)}": gates.`);
    const text = cardText('Apply as design v2 of T (t):', lines);
    expect(text.length).toBeLessThanOrEqual(1400);
    expect(text.split('\n').at(-1)).toMatch(/^- \.\.\. and \d+ more changes\. The room's History shows every change\.$/);
    expect(cardText('Head:', ['one', 'two'])).toBe('Head:\n- one\n- two');
    expect(cardText('Head:', ['y'.repeat(500)]).length).toBeLessThan(320);
  });

  it('shows every field of a removed block, so the Client sees what goes', () => {
    const base = small();
    const { doc } = applyOps(base, [{ op: 'remove', id: 'D2' }]);
    expect(blockDiff(base, doc)).toEqual([
      { id: 'D2', kind: 'decision', title: 'Two', change: 'removed', fields: [{ field: 'title', before: 'Two', after: null }, { field: 'body', before: 'b2', after: null }] },
    ]);
  });

  it('diffs two versions field by field', () => {
    const base = small();
    const { doc } = applyOps(base, [{ op: 'update', id: 'D2', set: { body: 'new' } }, { op: 'add', block: { kind: 'decision', id: 'D3', title: 'Three', body: 'b3' } }]);
    expect(blockDiff(base, doc)).toEqual([
      { id: 'D2', kind: 'decision', title: 'Two', change: 'changed', fields: [{ field: 'body', before: 'b2', after: 'new' }] },
      { id: 'D3', kind: 'decision', title: 'Three', change: 'added', fields: [{ field: 'title', before: null, after: 'Three' }, { field: 'body', before: null, after: 'b3' }] },
    ]);
  });
});

describe('the markdown of a design', () => {
  it('keeps a list item with line breaks as one item: every continuation line is indented', () => {
    const doc = { title: 'T', blocks: [{ id: 'CP-1', kind: 'checkpoint', steps: ['First\n\n# Second', 'Third'] }] } as unknown as Doc;
    const body = designMarkdown(doc, 1);
    expect(body).toContain('- First\n  \n  # Second\n- Third');
  });
});

describe('choices of an open decision', () => {
  const withChoices = (choices: unknown) => ({ format: 1, title: 'T', blocks: [{ kind: 'open', id: 'O-x', title: 'X', body: 'b', choices }] });

  it('accepts up to 6 one-line choices of at most 200 characters', () => {
    expect(() => parseDesign(withChoices(['One', 'Two', 'Three', 'Four', 'Five', 'x'.repeat(200)]))).not.toThrow();
  });

  it('refuses 7 choices, an empty one, one over 200 characters, one with a line break, a control or format character, or a padded one', () => {
    expect(() => parseDesign(withChoices(Array.from({ length: 7 }, (_, n) => `Choice ${n}`)))).toThrow(/not valid/);
    expect(() => parseDesign(withChoices(['']))).toThrow(/not valid/);
    expect(() => parseDesign(withChoices(['x'.repeat(201)]))).toThrow(/not valid/);
    expect(() => parseDesign(withChoices(['one\ntwo']))).toThrow(/one line/);
    expect(() => parseDesign(withChoices(['one\rtwo']))).toThrow(/one line/);
    expect(() => parseDesign(withChoices(['one two']))).toThrow(/one line/);
    expect(() => parseDesign(withChoices(['one‮two']))).toThrow(/one line/);
    expect(() => parseDesign(withChoices([' padded']))).toThrow(/no space at either end/);
    expect(() => parseDesign(withChoices([]))).toThrow(/not valid/);
    expect(() => parseDesign(withChoices('one'))).toThrow(/not valid/);
  });

  it('lists each choice on its own line of the Confirm card, and in the markdown download', () => {
    const base = small();
    const ops = [{ op: 'update', id: 'O-host', set: { choices: ['The app host', 'The shared host'] } }];
    expect(describeRevision(base, ops)).toEqual(['Change open decision O-host "Host": choices.', 'Choice 1 of O-host: The app host', 'Choice 2 of O-host: The shared host']);
    const added = [{ op: 'add', block: { kind: 'open', id: 'O-new', title: 'New', body: 'b', choices: ['A', 'B'] } }];
    expect(describeRevision(base, added)).toEqual(['Add open decision O-new "New".', 'Choice 1 of O-new: A', 'Choice 2 of O-new: B']);
    const md = designMarkdown(applyOps(base, ops).doc, 2);
    expect(md).toContain('choices:\n\n- The app host\n- The shared host\n');
  });
});
