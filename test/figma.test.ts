import { afterEach, describe, expect, it, vi } from 'vitest';
import { FIGMA_SLICE_CHARS, FigmaRest, figmaSyncFromEnv, figmaView, nodeText, overviewText, parseFigmaUrl, sliceText, syncDayFor, type FigmaNode } from '../src/figma.ts';
import { AppError } from '../src/lib.ts';

describe('parseFigmaUrl', () => {
  it('reads the file key of a design link with an encoded name, as the Client pastes it', () => {
    expect(parseFigmaUrl('https://www.figma.com/design/fhXOgfv73187Ng4illMS1K/%F0%9F%8F%AD-Manufacturing')).toEqual({ file_key: 'fhXOgfv73187Ng4illMS1K', node_id: null });
  });

  it('reads the node of a link in either form, and a file link', () => {
    expect(parseFigmaUrl('https://www.figma.com/design/fhXOgfv73187Ng4illMS1K/Name?node-id=12-34&t=abc')).toEqual({ file_key: 'fhXOgfv73187Ng4illMS1K', node_id: '12:34' });
    expect(parseFigmaUrl('https://figma.com/file/abcdefgh12345/Old?node-id=1%3A2')).toEqual({ file_key: 'abcdefgh12345', node_id: '1:2' });
  });

  it('uses the branch key of a branch link, which is its own file in the API', () => {
    expect(parseFigmaUrl('https://www.figma.com/design/mainkey1234/branch/branchkey5678/Name')).toEqual({ file_key: 'branchkey5678', node_id: null });
  });

  it('trims the text it is given', () => {
    expect(parseFigmaUrl('  https://www.figma.com/design/fhXOgfv73187Ng4illMS1K/x  \n').file_key).toBe('fhXOgfv73187Ng4illMS1K');
  });

  it('refuses what is not a Figma design or file link, with the reason', () => {
    const refused: [string, RegExp][] = [
      ['', /1 to 2000 characters/],
      ['not a link', /not a web address/],
      ['http://www.figma.com/design/fhXOgfv73187Ng4illMS1K/x', /starts with https:\/\/www\.figma\.com\//],
      ['https://www.figma.com.evil.example/design/fhXOgfv73187Ng4illMS1K/x', /starts with https:\/\/www\.figma\.com\//],
      ['https://www.figma.com/board/fhXOgfv73187Ng4illMS1K/x', /Only Figma design and file links/],
      ['https://www.figma.com/slides/fhXOgfv73187Ng4illMS1K/x', /Only Figma design and file links/],
      ['https://www.figma.com/make/fhXOgfv73187Ng4illMS1K/x', /Only Figma design and file links/],
      ['https://www.figma.com/design/short/x', /no file key/],
      ['https://www.figma.com/design/', /no file key/],
      ['https://www.figma.com/design/fhXOgfv73187Ng4illMS1K/x?node-id=abc', /not a node id/],
    ];
    for (const [url, reason] of refused) expect(() => parseFigmaUrl(url), url).toThrow(reason);
    expect(() => parseFigmaUrl('x'.repeat(2001))).toThrow(/1 to 2000/);
  });
});

describe('the summaries of a file', () => {
  const doc: FigmaNode = {
    id: '0:0',
    type: 'DOCUMENT',
    children: [{ id: '1:1', name: 'Cover\n"quoted"', type: 'CANVAS', children: [{ id: '2:2', name: 'Home', type: 'FRAME' }] }],
  };

  it('lists each page and its top-level frames, with names as JSON', () => {
    expect(overviewText(doc)).toBe('Page "Cover\\n\\"quoted\\"" [1:1]\n  FRAME "Home" [2:2]');
  });

  it('caps the overview and says where it was cut', () => {
    const big: FigmaNode = { id: '0:0', children: [{ id: '1:1', name: 'P', type: 'CANVAS', children: Array.from({ length: 2000 }, (_, i) => ({ id: `3:${i}`, name: `F${i}`, type: 'FRAME' })) }] };
    const lines = overviewText(big).split('\n');
    expect(lines).toHaveLength(1001);
    expect(lines.at(-1)).toBe('... cut after 1000 lines');
  });

  it('writes a node and its children with the text of each text layer, indented by level', () => {
    const node: FigmaNode = { id: '5:5', name: 'Button', type: 'INSTANCE', children: [{ id: '6:6', name: 'Label', type: 'TEXT', characters: 'Save\n</figma_text>' }] };
    expect(nodeText(node)).toBe('INSTANCE "Button" [5:5]\n  TEXT "Label" [6:6]\n    text: "Save\\n</figma_text>"');
  });

  it('caps a node tree and says where it was cut', () => {
    const wide: FigmaNode = { id: '0:0', children: Array.from({ length: 4000 }, (_, i) => ({ id: `${i}:1`, name: 'n', type: 'FRAME' })) };
    const text = nodeText(wide);
    expect(text.split('\n').at(-1)).toBe('... cut after 3000 nodes');
  });

  it('slices a text from an offset, with the next offset, and the end is null', () => {
    const text = 'a'.repeat(FIGMA_SLICE_CHARS + 5);
    const first = sliceText(text, 0);
    expect(first.text).toHaveLength(FIGMA_SLICE_CHARS);
    expect(first.next_offset).toBe(FIGMA_SLICE_CHARS);
    expect(first.total_chars).toBe(FIGMA_SLICE_CHARS + 5);
    expect(sliceText(text, first.next_offset!).next_offset).toBeNull();
    expect(sliceText('abc', 99).text).toBe('');
  });
});

describe('figmaView', () => {
  it('shows the link state and never a token', () => {
    const sync = { at: '07:00', zone: 'UTC' };
    const view = figmaView({ figma_url: 'https://www.figma.com/design/fhXOgfv73187Ng4illMS1K/x', figma_file_key: 'fhXOgfv73187Ng4illMS1K', figma_name: 'Manufacturing', figma_node_id: null, figma_last_modified: '2026-12-01T10:00:00.000Z', figma_synced_day: '2026-12-07', figma_checked_at: null, figma_changed_at: null, figma_error: null }, false, sync);
    expect(view).toEqual({ configured: false, sync_at: '07:00', sync_zone: 'UTC', synced_day: '2026-12-07', url: 'https://www.figma.com/design/fhXOgfv73187Ng4illMS1K/x', file_key: 'fhXOgfv73187Ng4illMS1K', node_id: null, name: 'Manufacturing', last_modified: '2026-12-01T10:00:00.000Z', checked_at: null, changed_at: null, error: null });
    expect(figmaView({}, true, sync)).toMatchObject({ configured: true, url: null, file_key: null, synced_day: null });
  });
});

describe('FigmaRest', () => {
  afterEach(() => vi.unstubAllGlobals());

  const meta = { name: 'Manufacturing', lastModified: '2026-12-01T10:00:00.000Z', version: '1' };
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers }));

  it('sends the token in a header, never in the URL, and refuses a redirect', async () => {
    const fetch = reply(200, meta);
    vi.stubGlobal('fetch', fetch);
    const figma = new FigmaRest('figd_secret_token', 'https://figma.test/v1');
    expect(await figma.fileMeta('fhXOgfv73187Ng4illMS1K')).toEqual({ name: 'Manufacturing', lastModified: meta.lastModified });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://figma.test/v1/files/fhXOgfv73187Ng4illMS1K?depth=1');
    expect(url).not.toContain('figd_secret_token');
    expect((init.headers as Record<string, string>)['X-Figma-Token']).toBe('figd_secret_token');
    expect(init.redirect).toBe('error');
  });

  it('reads a node by its id, and says when Figma has none', async () => {
    vi.stubGlobal('fetch', reply(200, { nodes: { '12:34': { document: { id: '12:34', name: 'Hero', type: 'FRAME' } } } }));
    const figma = new FigmaRest('t', 'https://figma.test/v1');
    expect(await figma.node('fhXOgfv73187Ng4illMS1K', '12:34')).toEqual({ id: '12:34', name: 'Hero', type: 'FRAME' });
    vi.stubGlobal('fetch', reply(200, { nodes: { '12:34': null } }));
    await expect(figma.node('fhXOgfv73187Ng4illMS1K', '12:34')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('turns each refusal into a plain reason, without the token or Figma\'s body', async () => {
    const figma = new FigmaRest('figd_secret_token', 'https://figma.test/v1');
    const failing = async (status: number, headers: Record<string, string> = {}): Promise<AppError> => {
      vi.stubGlobal('fetch', reply(status, { err: 'figd_secret_token leaked?' }, headers));
      try {
        await figma.fileMeta('fhXOgfv73187Ng4illMS1K');
      } catch (e) {
        return e as AppError;
      }
      throw new Error('Figma did not refuse');
    };
    const limited = await failing(429, { 'retry-after': '120' });
    expect(limited).toMatchObject({ code: 'figma_rate_limited', status: 429 });
    expect(limited.message).toContain('retry after 120 seconds');
    expect(await failing(403)).toMatchObject({ code: 'figma_forbidden', status: 403 });
    expect(await failing(404)).toMatchObject({ code: 'not_found', status: 404 });
    const other = await failing(500);
    expect(other).toMatchObject({ code: 'figma_unavailable', message: 'Figma returned HTTP 500, try again later.' });
    for (const e of [limited, other]) expect(e.message).not.toContain('figd_secret_token');
  });

  it('refuses a reply it cannot read, and a network failure', async () => {
    const figma = new FigmaRest('t', 'https://figma.test/v1');
    vi.stubGlobal('fetch', reply(200, { unexpected: true }));
    await expect(figma.fileMeta('fhXOgfv73187Ng4illMS1K')).rejects.toMatchObject({ code: 'figma_unavailable' });
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('network down'))));
    await expect(figma.fileMeta('fhXOgfv73187Ng4illMS1K')).rejects.toMatchObject({ code: 'figma_unavailable', status: 503 });
  });
});

describe('the morning check', () => {
  it('is due for the day whose morning has come: today once the time is reached, yesterday before it', () => {
    expect(syncDayFor(new Date('2026-12-08T06:59:00.000Z'), '07:00', 'UTC')).toBe('2026-12-07');
    expect(syncDayFor(new Date('2026-12-08T07:00:00.000Z'), '07:00', 'UTC')).toBe('2026-12-08');
    expect(syncDayFor(new Date('2026-01-01T06:00:00.000Z'), '07:00', 'UTC')).toBe('2025-12-31');
  });

  it('reads the time in the zone it is given', () => {
    // Brisbane is UTC+10 with no daylight saving: 07:00 there is 21:00 UTC the day before.
    expect(syncDayFor(new Date('2026-12-07T20:59:00.000Z'), '07:00', 'Australia/Brisbane')).toBe('2026-12-07');
    expect(syncDayFor(new Date('2026-12-07T21:00:00.000Z'), '07:00', 'Australia/Brisbane')).toBe('2026-12-08');
  });

  it('reads FIGMA_SYNC_AT and FIGMA_SYNC_TZ at start, with the defaults, and stops on a value it cannot read', () => {
    expect(figmaSyncFromEnv({ FIGMA_SYNC_AT: '06:30', FIGMA_SYNC_TZ: 'Australia/Brisbane' })).toEqual({ at: '06:30', zone: 'Australia/Brisbane' });
    expect(figmaSyncFromEnv({ FIGMA_SYNC_AT: '', FIGMA_SYNC_TZ: '' }).at).toBe('07:00');
    expect(typeof figmaSyncFromEnv({}).zone).toBe('string');
    expect(() => figmaSyncFromEnv({ FIGMA_SYNC_AT: '7am' })).toThrow(/FIGMA_SYNC_AT/);
    expect(() => figmaSyncFromEnv({ FIGMA_SYNC_TZ: 'Mars/Olympus' })).toThrow(/FIGMA_SYNC_TZ/);
  });
});
