import { z } from 'zod';
import { AppError, invalid } from './lib.ts';

/**
 * Figma for initiatives (the triglav-initiatives skill, "Figma"). An initiative links one Figma file, from a full link the
 * Client pastes. The server checks the file's last-modified time once each morning (initiative-figma.ts) and the
 * Architect reads it with read_figma. The token is the server's own (FIGMA_TOKEN): no agent process ever gets it, and the
 * text Figma returns is designer-written data, quoted and never followed.
 */

export const FIGMA_FILE_KEY = /^[A-Za-z0-9]{8,64}$/;
export const FIGMA_NODE_ID = /^\d{1,10}:\d{1,10}$/;
/** A failed check is tried again after this many seconds, until one succeeds. */
export const FIGMA_RETRY_SEC = 10 * 60;
/** The default local time of the morning check (the Client's day starts with the previous day's finished work). */
export const FIGMA_SYNC_AT_DEFAULT = '07:00';
/** The depth of the node tree read_figma asks Figma for. */
export const FIGMA_NODE_DEPTH = 6;
/** One slice of text read_figma returns, in characters; the Architect asks for the next one with next_offset. */
export const FIGMA_SLICE_CHARS = 30_000;
const MAX_URL = 2000;
const MAX_LINES = 1000;
const MAX_NODES = 3000;

export type FigmaLink = { file_key: string; node_id: string | null };

/**
 * A Figma link to a file: design or file, with the node it points at (node-id, dash or colon). A branch of a design file
 * is its own file in the API, so its key is the one the link names after /branch/. Anything else (FigJam, Slides, Make,
 * prototypes, a different host) is refused with the reason, so the Client knows why a link did not save.
 */
export function parseFigmaUrl(raw: string): FigmaLink {
  const text = raw.trim();
  if (text.length === 0 || text.length > MAX_URL) throw invalid(`A Figma link is 1 to ${MAX_URL} characters.`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid('That is not a web address. Paste the full Figma link, starting with https://www.figma.com/.');
  }
  if (url.protocol !== 'https:' || (url.hostname !== 'www.figma.com' && url.hostname !== 'figma.com')) {
    throw invalid('A Figma link starts with https://www.figma.com/.');
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'design' && parts[0] !== 'file') {
    throw invalid('Only Figma design and file links are supported (figma.com/design/... or figma.com/file/...). FigJam boards, Slides, Make files and prototypes are not.');
  }
  const file_key = parts[2] === 'branch' && parts[3] ? parts[3] : parts[1];
  if (!file_key || !FIGMA_FILE_KEY.test(file_key)) throw invalid('The Figma link has no file key after /design/ or /file/.');
  const raw_node = url.searchParams.get('node-id');
  let node_id: string | null = null;
  if (raw_node) {
    const colon = raw_node.replace('-', ':');
    if (!FIGMA_NODE_ID.test(colon)) throw invalid('The node-id in the Figma link is not a node id, such as 12-34.');
    node_id = colon;
  }
  return { file_key, node_id };
}

/**
 * The day whose morning check is due at `now`: today's when the local time has reached `at`, else yesterday's. A server that was
 * off or asleep finds the day it missed here, and runs that one check, so it never queues one check per missed day.
 */
export function syncDayFor(now: Date, at: string, zone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const [h, m] = at.split(':').map(Number) as [number, number];
  const reached = Number(parts.hour) * 60 + Number(parts.minute) >= h * 60 + m;
  const today = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  return new Date(reached ? today : today - 86_400_000).toISOString().slice(0, 10);
}

/** FIGMA_SYNC_AT (HH:MM) and FIGMA_SYNC_TZ (an IANA zone name). Both are read at start; a bad value stops the server. */
export function figmaSyncFromEnv(env: NodeJS.ProcessEnv): { at: string; zone: string } {
  const at = env.FIGMA_SYNC_AT || FIGMA_SYNC_AT_DEFAULT;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new Error(`FIGMA_SYNC_AT must be a time of day, such as 07:00 (got "${at}").`);
  const zone = env.FIGMA_SYNC_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    throw new Error(`FIGMA_SYNC_TZ must be an IANA zone name, such as Australia/Brisbane (got "${zone}").`);
  }
  return { at, zone };
}

export type FigmaMeta = { name: string; lastModified: string };

export type FigmaNode = { id: string; name?: string; type?: string; characters?: string; children?: FigmaNode[] };

/** What the server reads from Figma. The parsed shapes are checked here, so the summaries never see a surprise. */
export interface FigmaSource {
  fileMeta(fileKey: string): Promise<FigmaMeta>;
  /** The file's pages, and the top-level frames of each page (Figma's depth 2). */
  overview(fileKey: string): Promise<FigmaNode>;
  /** One node and its children, to FIGMA_NODE_DEPTH levels. */
  node(fileKey: string, nodeId: string): Promise<FigmaNode>;
}

const MetaSchema = z.object({ name: z.string(), lastModified: z.string() }).passthrough();
const NodeSchema: z.ZodType<FigmaNode> = z.lazy(() =>
  z
    .object({
      id: z.string(),
      name: z.string().optional(),
      type: z.string().optional(),
      characters: z.string().optional(),
      children: z.array(NodeSchema).optional(),
    })
    .passthrough(),
);
const DocumentSchema = z.object({ document: NodeSchema }).passthrough();
const NodesSchema = z.object({ nodes: z.record(z.string(), z.object({ document: NodeSchema }).passthrough().nullable()) }).passthrough();

/**
 * Figma's REST API with a personal token, read-only. Calls go to api.figma.com only, never follow a redirect, and time
 * out. Errors name the cause and never the token or Figma's body.
 */
export class FigmaRest implements FigmaSource {
  private readonly token: string;
  private readonly base: string;

  constructor(token: string, base = 'https://api.figma.com/v1') {
    this.token = token;
    this.base = base;
  }

  async fileMeta(fileKey: string): Promise<FigmaMeta> {
    const body = await this.get(`/files/${encodeURIComponent(fileKey)}?depth=1`, MetaSchema);
    return { name: body.name, lastModified: body.lastModified };
  }

  async overview(fileKey: string): Promise<FigmaNode> {
    return (await this.get(`/files/${encodeURIComponent(fileKey)}?depth=2`, DocumentSchema)).document;
  }

  async node(fileKey: string, nodeId: string): Promise<FigmaNode> {
    const path = `/files/${encodeURIComponent(fileKey)}/nodes?ids=${encodeURIComponent(nodeId)}&depth=${FIGMA_NODE_DEPTH}`;
    const body = await this.get(path, NodesSchema);
    const found = body.nodes[nodeId];
    if (!found) throw new AppError('not_found', 'Figma has no node with that id in this file.', 404);
    return found.document;
  }

  private async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        headers: { 'X-Figma-Token': this.token },
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AppError('figma_unavailable', 'Figma could not be reached, try again later.', 503);
    }
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after'));
      throw new AppError('figma_rate_limited', `Figma is rate limiting Triglav${wait > 0 ? `; retry after ${Math.ceil(wait)} seconds` : ''}.`, 429);
    }
    if (res.status === 403) throw new AppError('figma_forbidden', 'Figma refused access to this file. Share it with the account that owns FIGMA_TOKEN.', 403);
    if (res.status === 404) throw new AppError('not_found', 'Figma has no file with that key, or the account cannot see it.', 404);
    if (!res.ok) throw new AppError('figma_unavailable', `Figma returned HTTP ${res.status}, try again later.`, 503);
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new AppError('figma_unavailable', 'Figma sent a reply Triglav could not read.', 503);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new AppError('figma_unavailable', 'Figma sent a reply Triglav could not read.', 503);
    return parsed.data;
  }
}

/** A node's label: its name as JSON, so a line break or a quote in a name cannot shape the text around it. */
const label = (n: FigmaNode) => `${JSON.stringify(n.name ?? '')} [${n.id}]`;

/** The file as a list: each page, then its top-level frames. Capped at MAX_LINES, with the cut said. */
export function overviewText(doc: FigmaNode): string {
  const lines: string[] = [];
  for (const page of doc.children ?? []) {
    if (lines.length >= MAX_LINES) break;
    lines.push(`Page ${label(page)}`);
    for (const frame of page.children ?? []) {
      if (lines.length >= MAX_LINES) break;
      lines.push(`  ${frame.type ?? 'NODE'} ${label(frame)}`);
    }
  }
  if (lines.length >= MAX_LINES) lines.push(`... cut after ${MAX_LINES} lines`);
  return lines.join('\n');
}

/** A node and its children, one per line, indented by level, with the text of each text layer. Capped at MAX_NODES. */
export function nodeText(root: FigmaNode): string {
  const out: string[] = [];
  let count = 0;
  const walk = (n: FigmaNode, level: number) => {
    if (count >= MAX_NODES) return;
    count++;
    const pad = '  '.repeat(Math.min(level, 12));
    out.push(`${pad}${n.type ?? 'NODE'} ${label(n)}`);
    if (n.characters !== undefined) out.push(`${pad}  text: ${JSON.stringify(n.characters)}`);
    for (const c of n.children ?? []) walk(c, level + 1);
  };
  walk(root, 0);
  if (count >= MAX_NODES) out.push(`... cut after ${MAX_NODES} nodes`);
  return out.join('\n');
}

/** One slice of a text, from offset, with the offset of the next slice (null at the end). */
export function sliceText(text: string, offset: number): { text: string; next_offset: number | null; total_chars: number } {
  const start = Math.min(Math.max(0, Math.floor(offset)), text.length);
  const slice = text.slice(start, start + FIGMA_SLICE_CHARS);
  const end = start + slice.length;
  return { text: slice, next_offset: end < text.length ? end : null, total_chars: text.length };
}

/** The link's state as the room sees it. It carries no token, and nothing Figma wrote except the name. */
export function figmaView(r: Record<string, unknown>, configured: boolean, sync: { at: string; zone: string }) {
  return {
    configured,
    sync_at: sync.at,
    sync_zone: sync.zone,
    synced_day: (r.figma_synced_day as string | null) ?? null,
    url: (r.figma_url as string | null) ?? null,
    file_key: (r.figma_file_key as string | null) ?? null,
    node_id: (r.figma_node_id as string | null) ?? null,
    name: (r.figma_name as string | null) ?? null,
    last_modified: (r.figma_last_modified as string | null) ?? null,
    checked_at: (r.figma_checked_at as Date | null) ?? null,
    changed_at: (r.figma_changed_at as Date | null) ?? null,
    error: (r.figma_error as string | null) ?? null,
  };
}
