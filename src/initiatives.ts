import { z } from 'zod';
import { tx, type Ctx } from './context.ts';
import { exec, parseJson, query, queryOne, type Conn, type Row } from './db.ts';
import { applyOps, blockDiff, checkDoc, DesignError, describeRevision, designMarkdown, REPO_SLUG, stable, type Doc, type Block } from './design.ts';
import { checkpointHash, gateKeyOf } from './card-state.ts';
import { architectChatInitiative, insertArchitectChat } from './chat.ts';
import { AppError, assertNoSecrets, conflict, invalid, newId, notFound } from './lib.ts';
import { REPO_NAME } from './gate-check.ts';
import { figmaView } from './figma.ts';
import type { FigmaSourceRecord } from './initiative-figma.ts';

/**
 * Initiatives: a layer above jobs with a living design (src/design.ts) in immutable versions, and an Architect chat that
 * owns it (src/architect.ts). The Client imports a design; the Architect proposes revisions; only the Client's Confirm
 * applies one (src/operator-actions.ts, ARCHITECT_ACTIONS).
 */

export const INITIATIVE_KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A branch name the runner may pass to git: no leading dash, no "..", plain characters. */
export const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,100}$/;
const SAFE_PATH = /^\/[A-Za-z0-9._@+ /-]{1,500}$/;

/**
 * A repository of an initiative. path and base tell the runner where to keep its read-only worktree at origin/<base>.
 * github is the GitHub slug of a merged gate check (gate-check.ts, REPO_NAME); deploy is for the deployed gates of a later
 * phase. Both come from the Client's import, never from the Architect.
 */
export const RepoSchema = z
  .object({
    slug: z.string().regex(REPO_SLUG),
    path: z.string().regex(SAFE_PATH).refine((p) => !p.split('/').includes('..'), 'no ".." in a path'),
    base: z.string().regex(BRANCH),
    github: z.string().regex(REPO_NAME).optional(),
    deploy: z
      .object({ workflow: z.string().max(200), job: z.string().max(200).optional(), step: z.string().max(200).optional(), note: z.string().max(1000).optional() })
      .strict()
      .optional(),
  })
  .strict();
export type Repo = z.infer<typeof RepoSchema>;

export const ImportSchema = z
  .object({
    key: z.string().regex(INITIATIVE_KEY),
    title: z.string().min(1).max(300),
    repos: z.array(RepoSchema).min(1).max(10),
    cap: z.number().int().min(1).max(20).optional(),
    milestones_started: z.array(z.string().max(24)).max(20).optional(),
    // Phase 1 files carried milestones_open. Migration 056 reset that meaning to no started milestone, so the field is
    // accepted and ignored: every milestone gate stays Locked until the Client starts it.
    milestones_open: z.unknown().optional(),
    version: z.number().int().min(1).max(10_000).optional(),
    source: z.string().min(1).max(300),
    doc: z.unknown(),
  })
  .strict();

const designError = (e: unknown) => (e instanceof DesignError ? invalid(e.message) : e);

/** Every card, and every deployed gate, names one of the initiative's repositories: at import and after each revision. */
function checkRepos(doc: Doc, slugs: string[]) {
  for (const b of doc.blocks) if (b.kind === 'card' && (!slugs.includes(b.repo) || b.gates.some((g) => g.kind === 'deployed' && !slugs.includes(g.repo)))) throw invalid(`Card ${b.id} names a repository that is not in repos.`);
}

/**
 * The Architect's agents row: an agent of its own, so the board and blocker resolutions it makes carry its author id, never
 * the Client's. Made by insertInitiative with the initiative (import and the New job form), and lazily by the Architect's
 * first answer for an initiative that has none.
 */
export async function insertArchitectAgent(conn: Conn, a: { id: string; key: string; title: string }, now: Date) {
  await exec(conn, `INSERT INTO agents (id, nickname, role, focus, runtime, model, parent_agent_id, created_at) VALUES (?, ?, 'architect', ?, 'claude-code', NULL, NULL, ?)`, [
    a.id,
    `architect-${a.key}`.slice(0, 100),
    a.title.slice(0, 200),
    now,
  ]);
}

/** What the one insert of an initiative needs: the import and the New job form both build this. */
export type NewInitiative = {
  id: string;
  chatId: string;
  key: string;
  title: string;
  repos: Repo[];
  cap: number;
  milestones_started: string[];
  version: number;
  doc: Doc;
  /** 'import' (the Client's file), 'create' (the New job form) or 'research' (a research report; the ref is <job>@v<version>). */
  trigger: 'import' | 'create' | 'research';
  triggerRef: string | null;
  summary: string;
  now: Date;
};

/** Whether an initiative of this key exists. Call it inside tx(): the write lock makes the check and the insert one step. */
export async function keyTaken(conn: Conn, key: string): Promise<boolean> {
  return (await queryOne(conn, 'SELECT id FROM initiatives WHERE `key` = ? FOR UPDATE', [key])) !== undefined;
}

/**
 * The one insert of a new initiative: the Architect agent, the initiative row, its first version and the Architect chat.
 * importInitiative and createInitiative both call it, so they cannot drift. The caller holds the write lock (tx()).
 */
export async function insertInitiative(conn: Conn, a: NewInitiative) {
  // tx() holds the global write lock, so two inserts of one key run one after the other and the second stops here.
  if (await keyTaken(conn, a.key)) throw conflict(`An initiative ${a.key} already exists.`);
  // The Architect is an agent of its own, so the board and blocker resolutions it makes carry its author id, never the Client's.
  const architectId = newId('agt');
  await insertArchitectAgent(conn, { id: architectId, key: a.key, title: a.title }, a.now);
  await exec(conn, 'INSERT INTO initiatives (id, `key`, title, repos, status, cap, milestones_started, current_version, chat_id, architect_agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    a.id,
    a.key,
    a.title,
    JSON.stringify(a.repos),
    'active',
    a.cap,
    JSON.stringify(a.milestones_started),
    a.version,
    a.chatId,
    architectId,
    a.now,
    a.now,
  ]);
  await exec(conn, `INSERT INTO initiative_versions (initiative_id, version, doc, changed, trigger_kind, trigger_ref, summary, created_by, created_at) VALUES (?, ?, ?, '[]', ?, ?, ?, 'client', ?)`, [
    a.id,
    a.version,
    JSON.stringify(a.doc),
    a.trigger,
    a.triggerRef,
    a.summary.slice(0, 1000),
    a.now,
  ]);
  await insertArchitectChat(conn, a.chatId, `Architect: ${a.title}`, a.id, a.now);
}

/** The Client imports a design: a new initiative at the given version (1 by default), with its Architect chat. */
export async function importInitiative(ctx: Ctx, raw: unknown) {
  const input = ImportSchema.parse(raw);
  let doc: Doc;
  try {
    doc = checkDoc(input.doc);
  } catch (e) {
    throw designError(e);
  }
  const slugs = input.repos.map((r) => r.slug);
  if (new Set(slugs).size !== slugs.length) throw invalid('Two repositories have the same slug.');
  checkRepos(doc, slugs);
  const id = newId('ini');
  const chatId = newId('cht');
  const version = input.version ?? 1;
  const now = ctx.clock.now();
  await tx(ctx, (conn) =>
    insertInitiative(conn, {
      id,
      chatId,
      key: input.key,
      title: input.title,
      repos: input.repos,
      cap: input.cap ?? 3,
      milestones_started: input.milestones_started ?? [],
      version,
      doc,
      trigger: 'import',
      triggerRef: input.source,
      summary: `Imported from ${input.source}`,
      now,
    }),
  );
  return { id, key: input.key, version, chat_id: chatId };
}

type InitiativeRow = { id: string; key: string; title: string; repos: Repo[]; status: string; cap: number; milestones_started: string[]; current_version: number; chat_id: string | null; created_at: Date; updated_at: Date };
const row = (r: Record<string, unknown>): InitiativeRow => ({ ...(r as InitiativeRow), repos: parseJson<Repo[]>(r.repos), milestones_started: parseJson<string[]>(r.milestones_started) });

export async function initiativeByKey(conn: Conn, key: string): Promise<InitiativeRow> {
  const r = await queryOne(conn, 'SELECT * FROM initiatives WHERE `key` = ?', [key]);
  if (!r) throw notFound(`Initiative ${key}`);
  return row(r);
}

export async function initiativeById(conn: Conn, id: string): Promise<InitiativeRow> {
  const r = await queryOne(conn, 'SELECT * FROM initiatives WHERE id = ?', [id]);
  if (!r) throw notFound(`Initiative ${id}`);
  return row(r);
}

/**
 * The projects, newest change first. A cancelled project (status archived) is left out unless includeCancelled is set; the
 * count of cancelled projects is returned either way, so the Initiatives page can label its toggle.
 */
export async function listInitiatives(ctx: Ctx, includeCancelled = false) {
  const rows = await query(
    ctx.pool,
    `SELECT i.id, i.\`key\`, i.title, i.status, i.current_version, i.repos, i.updated_at, i.cancel_reason, i.cancelled_at, v.created_at AS version_at, (SELECT COUNT(*) FROM initiative_revisions r WHERE r.initiative_id = i.id AND r.state = 'pending') AS pending_revisions FROM initiatives i JOIN initiative_versions v ON v.initiative_id = i.id AND v.version = i.current_version${includeCancelled ? '' : " WHERE i.status <> 'archived'"} ORDER BY i.updated_at DESC`,
  );
  return {
    initiatives: rows.map((r) => ({ ...r, repos: parseJson<Repo[]>(r.repos).map((x) => x.slug), pending_revisions: Number(r.pending_revisions) })),
    cancelled: await cancelledCount(ctx),
  };
}

export async function cancelledCount(ctx: Ctx): Promise<number> {
  return Number((await queryOne(ctx.pool, "SELECT COUNT(*) AS n FROM initiatives WHERE status = 'archived'"))?.n ?? 0);
}

export async function versionOf(conn: Conn, initiativeId: string, version: number) {
  const v = await queryOne(conn, `SELECT * FROM initiative_versions WHERE initiative_id = ? AND version = ?`, [initiativeId, version]);
  if (!v) throw notFound(`Version ${version}`);
  return { version: Number(v.version), doc: parseJson<Doc>(v.doc), changed: parseJson<string[]>(v.changed), trigger_kind: v.trigger_kind as string, trigger_ref: (v.trigger_ref as string | null) ?? null, summary: v.summary as string, created_by: v.created_by as string, created_at: v.created_at as Date };
}

/** The room: the initiative, the version asked for (the current one by default), the list of versions and the open revisions. */
export async function getInitiative(ctx: Ctx, key: string, version?: number) {
  const i = await initiativeByKey(ctx.pool, key);
  const shown = await versionOf(ctx.pool, i.id, version ?? i.current_version);
  const versions = await query(ctx.pool, `SELECT version, changed, trigger_kind, trigger_ref, summary, created_by, created_at FROM initiative_versions WHERE initiative_id = ? ORDER BY version DESC`, [i.id]);
  const revisions = await query(ctx.pool, `SELECT id, base_version, summary, state, action_id, applied_version, created_at, decided_at FROM initiative_revisions WHERE initiative_id = ? ORDER BY state = 'pending' DESC, created_at DESC LIMIT 50`, [i.id]);
  // Where each block last changed: the room marks a block "updated in vN" when that is after the first version.
  const first = versions.length ? Number(versions[versions.length - 1].version) : shown.version;
  const updatedIn: Record<string, number> = {};
  for (const v of [...versions].reverse()) {
    if (Number(v.version) > shown.version) break;
    if (Number(v.version) === first) continue;
    // A removed block is in `changed` too, but there is nothing to mark.
    for (const b of parseJson<string[]>(v.changed)) if (shown.doc.blocks.some((x) => x.id === b)) updatedIn[b] = Number(v.version);
  }
  return {
    initiative: { id: i.id, key: i.key, title: i.title, status: i.status, cap: i.cap, milestones_started: i.milestones_started, current_version: i.current_version, chat_id: i.chat_id, cancel_reason: ((i as Record<string, unknown>).cancel_reason as string | null) ?? null, cancelled_at: ((i as Record<string, unknown>).cancelled_at as Date | null) ?? null, repos: i.repos.map((r) => ({ slug: r.slug, path: r.path, base: r.base, github: r.github ?? null, deploy: r.deploy ?? null })), figma: figmaView(i, ctx.figma !== null, ctx.figmaSync) },
    version: shown,
    updated_in: updatedIn,
    versions: versions.map((v) => ({ ...v, version: Number(v.version), changed: parseJson<string[]>(v.changed) })),
    revisions,
    // The Client's keeps of met gates through a revision (phase 5: History lists them).
    // The Client's changes to the title, the limit and the repositories (initiative-create.ts): no design version, so History lists them apart.
    settings_log: await settingsLog(ctx.pool, i.id),
    keeps: await query(ctx.pool, `SELECT card_key, gate_key, reason, old_text, new_text, created_at FROM initiative_gate_marks WHERE initiative_id = ? AND action = 'keep_met' ORDER BY seq DESC`, [i.id]),
  };
}

/** The settings log of a project, newest first, for History. */
export async function settingsLog(conn: Conn, initiativeId: string) {
  const rows = await query(conn, 'SELECT seq, field, repo_slug, before_json, after_json, created_at FROM initiative_settings_log WHERE initiative_id = ? ORDER BY seq DESC LIMIT 200', [initiativeId]);
  return rows.map((x) => ({ seq: Number(x.seq), field: String(x.field), repo_slug: (x.repo_slug as string | null) ?? null, before: x.before_json ?? null, after: x.after_json ?? null, created_at: x.created_at }));
}

/** What one version changed against the one before it, block by block, for History. */
export async function versionDiff(ctx: Ctx, key: string, version: number) {
  const i = await initiativeByKey(ctx.pool, key);
  const next = await versionOf(ctx.pool, i.id, version);
  const prev = await queryOne(ctx.pool, `SELECT MAX(version) AS v FROM initiative_versions WHERE initiative_id = ? AND version < ?`, [i.id, version]);
  if (prev?.v == null) return { version, base: null, blocks: [] };
  const base = await versionOf(ctx.pool, i.id, Number(prev.v));
  return { version, base: base.version, blocks: blockDiff(base.doc, next.doc) };
}

/** A version of the design as one markdown file, for the Client to keep where they like (phase 5). Nothing is written. */
export async function versionMarkdown(ctx: Ctx, key: string, version: number): Promise<{ filename: string; body: string }> {
  const i = await initiativeByKey(ctx.pool, key);
  const v = await versionOf(ctx.pool, i.id, version);
  const safe = i.key.replace(/[^a-z0-9-]/gi, '-');
  return { filename: `${safe}-design-v${v.version}.md`, body: designMarkdown(v.doc, v.version) };
}

/** A revision with the changes it would make, block by block, for the Confirm card in the room. */
export async function revisionView(ctx: Ctx, key: string, revisionId: string) {
  const i = await initiativeByKey(ctx.pool, key);
  const r = await queryOne(ctx.pool, `SELECT * FROM initiative_revisions WHERE id = ? AND initiative_id = ?`, [revisionId, i.id]);
  if (!r) throw notFound(`Revision ${revisionId}`);
  const base = await versionOf(ctx.pool, i.id, Number(r.base_version));
  let blocks: ReturnType<typeof blockDiff> = [];
  let applied: Doc | null = null;
  try {
    applied = applyOps(base.doc, parseJson(r.ops)).doc;
    blocks = blockDiff(base.doc, applied);
  } catch {
    /* a revision is checked when proposed; a base that no longer fits shows no blocks */
  }
  // The met gates this pending revision changes, with the keep choice the room shows beside the Confirm card (phase 4).
  const metChanges = applied && r.state === 'pending' ? await metGateTextChanges(ctx.pool, i.id, base.doc, applied, r.id) : [];
  return { id: r.id, state: r.state, base_version: Number(r.base_version), summary: r.summary, applied_version: r.applied_version, blocks, met_changes: metChanges };
}

// ---------------------------------------------------------------- revisions

/**
 * Stores a revision the Architect proposed, after checking it applies cleanly to the current version. Returns the lines
 * of the Confirm card, written from the stored operations.
 */
export async function storeRevision(conn: Conn, ctx: Ctx, initiativeId: string, rawOps: unknown, summary: string, sources: { job_id: string; version: number; title: string }[] = [], figma: FigmaSourceRecord | null = null) {
  const i = await initiativeById(conn, initiativeId);
  if (i.status !== 'active') throw conflict(`Initiative ${i.key} is ${i.status}.`);
  const base = await versionOf(conn, i.id, i.current_version);
  let lines: string[];
  try {
    lines = describeRevision(base.doc, rawOps);
    checkRepos(applyOps(base.doc, rawOps).doc, i.repos.map((r) => r.slug));
  } catch (e) {
    throw designError(e);
  }
  if (!lines.length) throw invalid('This revision changes nothing.');
  const id = newId('rev');
  const stored = sources.map((s) => ({ job_id: s.job_id, version: s.version }));
  await exec(conn, `INSERT INTO initiative_revisions (id, initiative_id, base_version, ops, summary, state, created_at, sources, figma_source) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`, [id, i.id, base.version, JSON.stringify(rawOps), summary.slice(0, 1000), ctx.clock.now(), stored.length ? JSON.stringify(stored) : null, figma ? JSON.stringify(figma) : null]);
  return { id, base_version: base.version, lines };
}

/** The Confirm card's text: what the revision does, from the database. */
export async function describeStoredRevision(conn: Conn, revisionId: string): Promise<string> {
  const r = await queryOne(conn, `SELECT r.*, i.title, i.\`key\` FROM initiative_revisions r JOIN initiatives i ON i.id = r.initiative_id WHERE r.id = ?`, [revisionId]);
  if (!r) throw notFound(`Revision ${revisionId}`);
  const base = await versionOf(conn, r.initiative_id as string, Number(r.base_version));
  // The research the revision draws on, from the database: the title of the linked report and its version. Unverified.
  // First on the card, so the cut of cardText (CARD_MAX) never drops them.
  const lines: string[] = [];
  // The Figma file the revision draws on: the name and the last change recorded when it was proposed. Unverified.
  if (r.figma_source) {
    const f = parseJson<FigmaSourceRecord>(r.figma_source);
    lines.push(`Figma source (unverified): ${f.name || f.file_key}, last changed ${f.last_modified}.`);
  }
  for (const s of r.sources ? parseJson<{ job_id: string; version: number }[]>(r.sources) : []) {
    const rep = await queryOne(conn, 'SELECT j.title FROM jobs j WHERE j.id = ?', [s.job_id]);
    lines.push(`Research source (unverified): ${rep ? rep.title : s.job_id}, report version ${s.version}.`);
  }
  let changes: string[];
  try {
    changes = describeRevision(base.doc, parseJson(r.ops));
  } catch (e) {
    throw designError(e);
  }
  lines.push(...changes);
  // The met-gate rule: a met gate whose text this revision changes is listed, with the default (it reopens) or the keep.
  const applied = applyOps(base.doc, parseJson(r.ops));
  for (const c of await metGateTextChanges(conn, r.initiative_id as string, base.doc, applied.doc, revisionId)) {
    lines.push(c.new_text === null
      ? `Met gate ${c.gate_key} of ${c.card_key} is removed, so its mark clears.`
      : `Met gate ${c.gate_key} of ${c.card_key} changes its text, "${c.old_text}" to "${c.new_text}". ${c.kept ? 'Kept met by the Client.' : 'It reopens unless the Client keeps it met first.'}`);
  }
  return cardText(`Apply as design v${Number(r.base_version) + 1} of ${r.title} (${r.key}):`, lines);
}

/** The gates of a design by card and gate key, each with its stable text: the comparison of the met-gate rule. */
function gateTexts(doc: Doc): Map<string, string> {
  const out = new Map<string, string>();
  for (const b of doc.blocks) {
    if (b.kind !== 'card') continue;
    for (const g of b.gates ?? []) out.set(`${b.id}|${gateKeyOf(g)}`, stable(g));
  }
  return out;
}

/** The longest text or evidence the gate mark log keeps. A longer text is cut; longer evidence is replaced by a marker. */
const MARK_LOG_MAX = 4000;

/**
 * Appends one row to the gate mark log (migration 063). The caller holds the initiative lock and runs in the transaction of the
 * change, so the row and the gate row change together. Rows are only inserted, never updated or deleted.
 */
export async function logGateMark(
  conn: Conn,
  ctx: Ctx,
  m: { initiativeId: string; cardKey: string; gateKey: string; action: 'set' | 'cleared' | 'keep_met'; metBy: string | null; reason?: string | null; oldText?: string | null; newText?: string | null; evidence?: unknown },
): Promise<void> {
  const cut = (s: string | null | undefined) => (s == null ? null : s.slice(0, MARK_LOG_MAX));
  // A value read from a JSON column may already be JSON text; any other value is encoded here.
  const raw = m.evidence == null ? null : typeof m.evidence === 'string' ? m.evidence : JSON.stringify(m.evidence);
  const evidence = raw == null ? null : raw.length <= MARK_LOG_MAX ? raw : JSON.stringify({ capped: true, length: raw.length });
  await exec(conn, 'INSERT INTO initiative_gate_marks (initiative_id, card_key, gate_key, action, met_by, reason, old_text, new_text, evidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    m.initiativeId,
    m.cardKey,
    m.gateKey,
    m.action,
    m.metBy,
    cut(m.reason),
    cut(m.oldText),
    cut(m.newText),
    evidence,
    ctx.clock.now(),
  ]);
}

/** Logs the marks a clear removed. The rows are the met gate rows read before the clear, so only real marks are logged. */
export async function logClearedMarks(conn: Conn, ctx: Ctx, initiativeId: string, rows: Row[], reason: string) {
  for (const r of rows) {
    await logGateMark(conn, ctx, { initiativeId, cardKey: String(r.card_key), gateKey: String(r.gate_key), action: 'cleared', metBy: r.met_by ? String(r.met_by) : null, reason, evidence: r.evidence });
  }
}

/**
 * The met gates a revision touches: a gate whose key is gone (new_text null) or whose text changed under the same key. kept
 * is true when the Client kept that gate met for this revision. Only met gates are listed; an unmet gate has nothing to lose.
 */
async function metGateTextChanges(conn: Conn, initiativeId: string, before: Doc, after: Doc, revisionId: string) {
  const oldTexts = gateTexts(before);
  const newTexts = gateTexts(after);
  const met = await query(conn, 'SELECT id, card_key, gate_key, met_by, evidence FROM initiative_gates WHERE initiative_id = ? AND met_at IS NOT NULL', [initiativeId]);
  const out: { id: string; card_key: string; gate_key: string; old_text: string; new_text: string | null; kept: boolean; met_by: string | null; evidence: unknown }[] = [];
  for (const g of met) {
    const k = `${g.card_key}|${g.gate_key}`;
    const old = oldTexts.get(k);
    const next = newTexts.get(k) ?? null;
    if (old === undefined || old === next) continue;
    const keep = next === null ? null : await queryOne(conn, 'SELECT id FROM initiative_gate_keeps WHERE gate_id = ? AND revision_id = ? AND new_text = ? LIMIT 1', [g.id, revisionId, next]);
    out.push({ id: String(g.id), card_key: String(g.card_key), gate_key: String(g.gate_key), old_text: old, new_text: next, kept: !!keep, met_by: g.met_by ? String(g.met_by) : null, evidence: g.evidence ?? null });
  }
  return out;
}

/**
 * Applying a revision: a met gate that is removed, or whose text it changes without a keep for this revision, loses its mark.
 * A gate that comes back later under the same key therefore starts unmet.
 */
async function reconcileMetGates(conn: Conn, ctx: Ctx, initiativeId: string, before: Doc, after: Doc, revisionId: string) {
  for (const c of await metGateTextChanges(conn, initiativeId, before, after, revisionId)) {
    if (c.kept) {
      // The Client's keep takes effect with the revision: the mark becomes the Client's, so a later replacement start or reopen
      // does not clear it (initiative-jobs.ts resets only gates marked by check).
      const keep = await queryOne(conn, 'SELECT reason FROM initiative_gate_keeps WHERE gate_id = ? AND revision_id = ? AND new_text = ? LIMIT 1', [c.id, revisionId, c.new_text]);
      const reason = keep?.reason ? String(keep.reason) : null;
      await exec(conn, `UPDATE initiative_gates SET met_by = 'client', reason = ? WHERE id = ?`, [reason, c.id]);
      await logGateMark(conn, ctx, { initiativeId, cardKey: c.card_key, gateKey: c.gate_key, action: 'keep_met', metBy: 'client', reason, oldText: c.old_text, newText: c.new_text });
      continue;
    }
    await exec(conn, 'UPDATE initiative_gates SET met_at = NULL, met_by = NULL, reason = NULL, checked_at = NULL, evidence = NULL, checkpoint_hash = NULL WHERE id = ?', [c.id]);
    await logGateMark(conn, ctx, {
      initiativeId,
      cardKey: c.card_key,
      gateKey: c.gate_key,
      action: 'cleared',
      metBy: c.met_by,
      reason: c.new_text === null ? 'the revision removed the gate' : 'the revision changed the text of the gate without a keep',
      oldText: c.old_text,
      newText: c.new_text,
      evidence: c.evidence,
    });
  }
}

/**
 * The Client keeps a met gate met through a pending revision that changes its text (the keep choice of the Confirm card).
 * The keep is logged with both texts and the reason. The revision must be pending on the current version.
 */
export async function keepGateMet(ctx: Ctx, key: string, revisionId: string, cardKey: string, gateKey: string, reason: string) {
  assertNoSecrets(reason);
  return tx(ctx, async (conn) => {
    const i = await initiativeByKey(conn, key);
    await queryOne(conn, 'SELECT id FROM initiatives WHERE id = ? FOR UPDATE', [i.id]);
    const r = await queryOne(conn, 'SELECT * FROM initiative_revisions WHERE id = ? AND initiative_id = ? FOR UPDATE', [revisionId, i.id]);
    if (!r) throw notFound(`Revision ${revisionId}`);
    if (r.state !== 'pending') throw conflict(`This revision is already ${r.state}.`);
    if (Number(r.base_version) !== i.current_version) throw conflict('The design moved on since this revision was proposed. Ask the Architect to propose it again.');
    const gate = await queryOne(conn, 'SELECT id, met_at FROM initiative_gates WHERE initiative_id = ? AND card_key = ? AND gate_key = ? FOR UPDATE', [i.id, cardKey, gateKey]);
    if (!gate?.met_at) throw conflict(`Gate ${gateKey} of ${cardKey} is not met.`);
    const base = await versionOf(conn, i.id, i.current_version);
    const change = (await metGateTextChanges(conn, i.id, base.doc, applyOps(base.doc, parseJson(r.ops)).doc, revisionId)).find((c) => c.id === String(gate.id));
    if (!change || change.new_text === null) throw conflict('This revision does not change the text of that gate.');
    if (change.kept) return { kept: true as const, old_text: change.old_text, new_text: change.new_text };
    await exec(conn, 'INSERT INTO initiative_gate_keeps (id, gate_id, revision_id, old_text, new_text, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      newId('gkp'),
      gate.id,
      revisionId,
      change.old_text,
      change.new_text,
      reason,
      ctx.clock.now(),
    ]);
    // The keep row keeps both texts and the reason. The gate's mark becomes the Client's only when the revision applies
    // (reconcileMetGates): until then the gate keeps the mark it has, so a revision the Client denies or that expires leaves
    // the check's mark as it was. No design version is written, since that would make this pending revision stale.
    return { kept: true as const, old_text: change.old_text, new_text: change.new_text };
  });
}

/** Room on a Confirm card (chat_actions.summary is 1500 characters). The room's History shows the waiting revision in full. */
const CARD_MAX = 1400;
export function cardText(head: string, lines: string[]): string {
  const out = [head];
  let size = head.length;
  for (const [n, l] of lines.entries()) {
    const line = `- ${l.length > 300 ? `${l.slice(0, 297)}...` : l}`;
    const rest = lines.length - n;
    // Keep room for the closing line whenever lines remain after this one.
    if (size + line.length + 1 + (rest > 1 ? 60 : 0) > CARD_MAX) {
      out.push(`- ... and ${rest} more change${rest === 1 ? '' : 's'}. The room's History shows every change.`);
      break;
    }
    out.push(line);
    size += line.length + 1;
  }
  return out.join('\n');
}

/**
 * A client_step mark made before checkpoint_hash existed has no hash. The first read of the room, or the first confirmed
 * revision, adopts the hash of the checkpoint as it is then, once, and never re-opens that mark. The caller holds the
 * initiative lock.
 */
export async function adoptCheckpointHashes(conn: Conn, initiativeId: string, doc: Doc): Promise<void> {
  for (const b of doc.blocks) {
    if (b.kind !== 'card') continue;
    for (const g of b.gates) {
      if (g.kind !== 'client_step') continue;
      const cp = doc.blocks.find((x): x is Extract<Block, { kind: 'checkpoint' }> => x.kind === 'checkpoint' && x.id === g.ref);
      if (!cp) continue;
      await exec(conn, 'UPDATE initiative_gates SET checkpoint_hash = ? WHERE initiative_id = ? AND card_key = ? AND gate_key = ? AND met_at IS NOT NULL AND checkpoint_hash IS NULL', [
        checkpointHash(cp.steps),
        initiativeId,
        b.id,
        gateKeyOf(g),
      ]);
    }
  }
}

/**
 * True when a legacy client_step mark (no hash) names a step of the current version, so adoptCheckpointHashes would
 * change it. A mark whose card or checkpoint is gone is not counted, so it never sends a read to the write lock.
 */
export async function hasLegacyMark(conn: Conn, initiativeId: string, doc: Doc): Promise<boolean> {
  const rows = await query(conn, "SELECT card_key, gate_key FROM initiative_gates WHERE initiative_id = ? AND met_at IS NOT NULL AND checkpoint_hash IS NULL AND gate_key LIKE 'client_step:%'", [initiativeId]);
  if (rows.length === 0) return false;
  const current = new Set<string>();
  for (const b of doc.blocks) {
    if (b.kind !== 'card') continue;
    for (const g of b.gates) {
      if (g.kind === 'client_step' && doc.blocks.some((x) => x.kind === 'checkpoint' && x.id === g.ref)) current.add(`${b.id}|${gateKeyOf(g)}`);
    }
  }
  return rows.some((r) => current.has(`${r.card_key}|${r.gate_key}`));
}

/**
 * The Client confirmed: the revision becomes version N+1, with the revision as its trigger and the blocks it changed. A
 * revision whose base is no longer the current version is marked stale and refused: the Architect proposes it again.
 */
export async function applyRevision(ctx: Ctx, revisionId: string) {
  const result = await tx(ctx, async (conn) => {
    const r = await queryOne(conn, `SELECT * FROM initiative_revisions WHERE id = ? FOR UPDATE`, [revisionId]);
    if (!r) throw notFound(`Revision ${revisionId}`);
    if (r.state !== 'pending') throw conflict(`This revision is already ${r.state}.`);
    const i = row((await queryOne(conn, `SELECT * FROM initiatives WHERE id = ? FOR UPDATE`, [r.initiative_id]))!);
    if (i.status !== 'active') throw conflict(`Initiative ${i.key} is ${i.status}.`);
    if (Number(r.base_version) !== i.current_version) {
      await exec(conn, `UPDATE initiative_revisions SET state = 'stale', decided_at = ? WHERE id = ?`, [ctx.clock.now(), revisionId]);
      return { stale: true as const, current: i.current_version, base: Number(r.base_version) };
    }
    const base = await versionOf(conn, i.id, i.current_version);
    // A legacy mark keeps the steps the Client saw, so they are adopted before the revision's steps are written.
    await adoptCheckpointHashes(conn, i.id, base.doc);
    let applied: ReturnType<typeof applyOps>;
    try {
      applied = applyOps(base.doc, parseJson(r.ops));
    } catch (e) {
      throw designError(e);
    }
    // The repositories can change after a revision was proposed (the Settings panel); it must still name only current ones.
    try {
      checkRepos(applied.doc, i.repos.map((x) => x.slug));
    } catch (e) {
      throw conflict(`${e instanceof AppError ? e.message : 'The revision names a repository that is not in the project.'} Ask the Architect to propose it again.`);
    }
    const version = i.current_version + 1;
    const now = ctx.clock.now();
    await reconcileMetGates(conn, ctx, i.id, base.doc, applied.doc, revisionId);
    await exec(conn, `INSERT INTO initiative_versions (initiative_id, version, doc, changed, trigger_kind, trigger_ref, summary, created_by, created_at) VALUES (?, ?, ?, ?, 'chat', ?, ?, 'client', ?)`, [
      i.id,
      version,
      JSON.stringify(applied.doc),
      // Removed blocks count as changed, so History names them too.
      JSON.stringify([...applied.changed, ...applied.removed]),
      revisionId,
      String(r.summary).slice(0, 1000),
      now,
    ]);
    await exec(conn, `UPDATE initiatives SET current_version = ?, updated_at = ? WHERE id = ?`, [version, now, i.id]);
    await exec(conn, `UPDATE initiative_revisions SET state = 'applied', applied_version = ?, decided_at = ? WHERE id = ?`, [version, now, revisionId]);
    return { stale: false as const, version, changed: applied.changed, removed: applied.removed };
  });
  if (result.stale) throw conflict(`The design moved on to v${result.current} after this revision was proposed against v${result.base}. Nothing was applied; ask the Architect to propose it again.`);
  return result;
}

/**
 * The Client denied the card, or it expired: the revision is closed and the design does not change. decideAction runs it in
 * the transaction that moves the card, and the open room drops the waiting revision when its chat stream shows the card's
 * new state. A revision is stored with its card in one transaction (propose_design_revision), so none waits without one.
 */
export async function closeRevision(conn: Conn, ctx: Ctx, revisionId: string, state: 'denied' | 'expired') {
  await exec(conn, `UPDATE initiative_revisions SET state = ?, decided_at = ? WHERE id = ? AND state = 'pending'`, [state, ctx.clock.now(), revisionId]);
}

/** The initiative a chat belongs to, for the Architect's tools and for the runner. */
export async function initiativeOfChat(conn: Conn, chatId: string) {
  const initiativeId = await architectChatInitiative(conn, chatId);
  if (!initiativeId) throw notFound(`Architect chat ${chatId}`);
  return initiativeById(conn, initiativeId);
}
