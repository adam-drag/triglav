import { tx, type Ctx } from './context.ts';
import { exec, query, queryOne, type Conn, type Row } from './db.ts';
import { FIGMA_NODE_ID, FIGMA_RETRY_SEC, nodeText, overviewText, parseFigmaUrl, sliceText, syncDayFor, type FigmaMeta } from './figma.ts';
import { wakeForFigmaChange } from './architect-wake.ts';
import { quotedField } from './initiative-reports.ts';
import { addSeconds, AppError, invalid, notFound } from './lib.ts';

/**
 * An initiative's Figma link (src/figma.ts): set and changed by the Client (PUT /api/initiatives/:key/figma), checked once a
 * morning by the scheduler, read by the Architect (read_figma), and cited by a design revision. The link is a setting, not a
 * design version, so setting it writes no version and no Confirm card.
 */

/**
 * The Client sets, changes or clears the link. Changing the file starts its record again: the first check after the link
 * records the file's last change as the baseline, so linking a file never wakes the Architect by itself. Changing only the
 * node keeps the record. Clearing removes everything Triglav learned from the file.
 */
export async function setFigma(ctx: Ctx, key: string, url: string | null) {
  const text = url === null ? '' : url.trim();
  const link = text === '' ? null : parseFigmaUrl(text);
  return tx(ctx, async (conn) => {
    const r = await queryOne(conn, 'SELECT id, figma_file_key FROM initiatives WHERE `key` = ? FOR UPDATE', [key]);
    if (!r) throw notFound(`Initiative ${key}`);
    const before = (r.figma_file_key ?? null) as string | null;
    if (!link) {
      await exec(conn, 'UPDATE initiatives SET figma_url = NULL, figma_file_key = NULL, figma_node_id = NULL, figma_name = NULL, figma_last_modified = NULL, figma_synced_day = NULL, figma_checked_at = NULL, figma_changed_at = NULL, figma_error = NULL WHERE id = ?', [r.id]);
    } else if (before === link.file_key) {
      await exec(conn, 'UPDATE initiatives SET figma_url = ?, figma_node_id = ? WHERE id = ?', [text, link.node_id, r.id]);
    } else {
      await exec(conn, 'UPDATE initiatives SET figma_url = ?, figma_file_key = ?, figma_node_id = ?, figma_name = NULL, figma_last_modified = NULL, figma_synced_day = NULL, figma_checked_at = NULL, figma_changed_at = NULL, figma_error = NULL WHERE id = ?', [text, link.file_key, link.node_id, r.id]);
    }
    return { ok: true, linked: link !== null, changed_file: link !== null && before !== link.file_key };
  });
}

/**
 * Records what Figma said about the file the link names, in the transaction that reads the link. A check that answers for a
 * file the link no longer names is dropped. A change since the last record wakes the Architect when the record is a morning
 * check (syncDay set): a read_figma does not wake it, because the Architect is the one reading. The morning check stamps
 * figma_synced_day, so the check is not due again until the next morning.
 */
async function recordFigmaMeta(conn: Conn, ctx: Ctx, initiativeId: string, fileKey: string, meta: FigmaMeta, syncDay: string | null): Promise<{ recorded: boolean; changed: boolean }> {
  const r = await queryOne(conn, 'SELECT id, figma_file_key, figma_last_modified, figma_changed_at, figma_synced_day FROM initiatives WHERE id = ? FOR UPDATE', [initiativeId]);
  if (!r || r.figma_file_key !== fileKey) return { recorded: false, changed: false };
  const prior = (r.figma_last_modified ?? null) as string | null;
  const changed = prior !== null && prior !== meta.lastModified;
  const now = ctx.clock.now();
  const changedAt = changed ? now : (r.figma_changed_at as Date | null);
  const syncedDay = syncDay ?? ((r.figma_synced_day ?? null) as string | null);
  await exec(conn, 'UPDATE initiatives SET figma_name = ?, figma_last_modified = ?, figma_checked_at = ?, figma_error = NULL, figma_changed_at = ?, figma_synced_day = ? WHERE id = ?', [meta.name, meta.lastModified, now, changedAt, syncedDay, initiativeId]);
  if (changed && syncDay !== null) await wakeForFigmaChange(conn, ctx, initiativeId, meta.lastModified);
  return { recorded: true, changed };
}

/** The reason a check failed, in plain words for the room. The token never appears in an AppError message. */
const failure = (error: unknown) => (error instanceof AppError ? error.message : 'Figma could not be checked.');

/**
 * Runs the morning check of every linked file whose check for the due day is not done. The scheduler calls this every minute,
 * and it costs nothing until a check is due. A file is checked once per day, and a machine that was off or asleep runs the one
 * check it missed when it next runs. A failed check stays due: it is tried again after FIGMA_RETRY_SEC, until one succeeds.
 */
export async function watchFigma(ctx: Ctx): Promise<void> {
  if (!ctx.figma) return;
  const now = ctx.clock.now();
  const day = syncDayFor(now, ctx.figmaSync.at, ctx.figmaSync.zone);
  const due: Row[] = await query(
    ctx.pool,
    `SELECT id, figma_file_key FROM initiatives WHERE figma_file_key IS NOT NULL AND status = 'active' AND (figma_synced_day IS NULL OR figma_synced_day < ?) AND (figma_checked_at IS NULL OR figma_checked_at < ?)`,
    [day, addSeconds(now, -FIGMA_RETRY_SEC)],
  );
  for (const d of due) {
    const fileKey = String(d.figma_file_key);
    let meta: FigmaMeta;
    try {
      meta = await ctx.figma.fileMeta(fileKey);
    } catch (error) {
      await exec(ctx.pool, 'UPDATE initiatives SET figma_checked_at = ?, figma_error = ? WHERE id = ? AND figma_file_key = ?', [ctx.clock.now(), failure(error).slice(0, 500), d.id, fileKey]);
      continue;
    }
    await tx(ctx, (conn) => recordFigmaMeta(conn, ctx, String(d.id), fileKey, meta, day));
  }
}

/**
 * The Architect's read_figma: the file's last change (recorded, so a revision can cite it) and one slice of its text. The
 * text is the node the link names, or the node_id given, or else the file's pages and top-level frames. It is data.
 */
export async function readFigma(ctx: Ctx, initiativeId: string, a: { node_id?: string; offset: number }) {
  const r = await queryOne(ctx.pool, 'SELECT id, figma_file_key, figma_node_id FROM initiatives WHERE id = ?', [initiativeId]);
  if (!r?.figma_file_key) throw new AppError('not_found', 'This initiative has no Figma file linked.', 404);
  if (!ctx.figma) throw new AppError('figma_unavailable', 'Figma is not set up on this server (FIGMA_TOKEN is not set).', 503);
  if (a.node_id !== undefined && !FIGMA_NODE_ID.test(a.node_id)) throw invalid('node_id is a Figma node id, such as 12:34.');
  const fileKey = String(r.figma_file_key);
  const node = a.node_id ?? ((r.figma_node_id as string | null) || null);
  const meta = await ctx.figma.fileMeta(fileKey);
  await tx(ctx, (conn) => recordFigmaMeta(conn, ctx, initiativeId, fileKey, meta, null));
  const body = node ? nodeText(await ctx.figma.node(fileKey, node)) : overviewText(await ctx.figma.overview(fileKey));
  const slice = sliceText(body, a.offset);
  // A closing tag inside a layer's text cannot end the quote early (the same defence as read_report).
  const defused = slice.text.replace(/<\/figma_text/gi, '&lt;/figma_text');
  return {
    file_key: fileKey,
    name: quotedField('figma_name', meta.name),
    last_modified: meta.lastModified,
    scope: node ? { node_id: node } : 'overview',
    text: `<figma_text>\n${defused}\n</figma_text>`,
    total_chars: slice.total_chars,
    next_offset: slice.next_offset,
  };
}

/** The Figma file a revision cites: the last change Triglav recorded must be the one the Architect cites. */
export type FigmaSourceRecord = { file_key: string; name: string; last_modified: string };

/**
 * Checks a revision's Figma citation (propose_design_revision). The citation is refused unless the initiative has a linked
 * file and its recorded last change is the one cited, so a revision cannot cite a change Triglav never saw.
 */
export async function checkedFigmaSource(conn: Conn, initiativeId: string, lastModified: string | undefined): Promise<FigmaSourceRecord | null> {
  if (lastModified === undefined) return null;
  const r = await queryOne(conn, 'SELECT figma_file_key, figma_name, figma_last_modified FROM initiatives WHERE id = ?', [initiativeId]);
  if (!r?.figma_file_key) throw invalid('This initiative has no Figma file linked, so a revision cannot cite one.');
  if (r.figma_last_modified !== lastModified) {
    throw invalid(`The Figma file changed after Triglav last recorded it (the last recorded change is ${r.figma_last_modified ?? 'none yet'}). Call read_figma again and cite the last_modified it returns.`);
  }
  return { file_key: String(r.figma_file_key), name: String(r.figma_name ?? ''), last_modified: lastModified };
}

/** The Figma part of get_initiative: the name and times, quoted as data, with the node the link names. */
export function figmaForArchitect(r: Row) {
  if (!r.figma_file_key) return null;
  return {
    name: quotedField('figma_name', r.figma_name ?? ''),
    node_id: (r.figma_node_id as string | null) ?? null,
    last_modified: (r.figma_last_modified as string | null) ?? null,
    changed_at: (r.figma_changed_at as Date | null) ?? null,
    checked_at: (r.figma_checked_at as Date | null) ?? null,
    error: (r.figma_error as string | null) ?? null,
  };
}
