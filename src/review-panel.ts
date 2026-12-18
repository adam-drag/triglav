import { tx, type Ctx } from './context.ts';
import { exec, query } from './db.ts';
import { emit } from './events.ts';
import { invalid } from './lib.ts';
import { checkAgainstCatalog, detectedRuntimes, RUNTIME_LABELS, SAFE, type Detected } from './models.ts';
import { configOf, DEFAULT_PANEL, LENSES, loadPanelConfig, MAX_CHEAP_SEATS, MAX_PANEL_SEATS, MAX_STRONG_COUNT, panelSeats, SEAT_MAX, type Lens, type LensConfig, type PanelConfig, type SeatConfig } from './code-review.ts';

/*
 * The Client's setting for the local code review panel: one strong seat (run once, or up to MAX_STRONG_COUNT times as repeat
 * members), up to MAX_CHEAP_SEATS cheap seats and lens seats (a lens and a shadow flag on top), each with a runtime, model
 * and effort, at most MAX_PANEL_SEATS seats in total. Saved in the `review_panel` row of `settings`. `requestCodeReview` reads it when a review is
 * requested, so a review that is already running keeps its seats. Without a row the panel is DEFAULT_PANEL. See
 * .claude/skills/triglav-code-review.
 */

// Fireworks is allowed for Staff and Seniors only (see models.ts FIREWORKS_ROLES), so review seats stay on the CLI runtimes.
const RUNTIMES = ['claude-code', 'codex'];

/** Throws a reason the Client can act on when the panel is not acceptable. The model and effort checks are the ones a role gets. */
export function validatePanel(det: Detected, input: unknown): PanelConfig {
  const o = input as { strong?: unknown; cheap?: unknown; lenses?: unknown } | null;
  if (!o || typeof o !== 'object' || !o.strong) throw invalid('The panel needs one strong seat.');
  if (!Array.isArray(o.cheap)) throw invalid('cheap must be a list of seats (it may be empty).');
  // Absent lenses means none: a panel saved before lenses existed, or a client that does not send them.
  if (o.lenses !== undefined && !Array.isArray(o.lenses)) throw invalid('lenses must be a list of lens seats (it may be empty).');
  const lenses: unknown[] = Array.isArray(o.lenses) ? o.lenses : [];
  if (o.cheap.length > MAX_CHEAP_SEATS) throw invalid(`The panel may have at most ${MAX_CHEAP_SEATS} cheap seats, not ${o.cheap.length}.`);
  // The repeat count of the strong seat: absent means once. A count of 1 is not stored, so a saved panel has one spelling.
  const rawCount = typeof o.strong === 'object' ? (o.strong as { count?: unknown }).count : undefined;
  if (rawCount !== undefined && rawCount !== null && (typeof rawCount !== 'number' || !Number.isInteger(rawCount) || rawCount < 1 || rawCount > MAX_STRONG_COUNT)) {
    throw invalid(`Strong seat: count must be a whole number from 1 to ${MAX_STRONG_COUNT}.`);
  }
  const count = typeof rawCount === 'number' ? rawCount : 1;
  if (count + o.cheap.length + lenses.length > MAX_PANEL_SEATS) {
    throw invalid(`The panel may start at most ${MAX_PANEL_SEATS} seats in total (the strong seat's count plus the cheap and lens seats), not ${count + o.cheap.length + lenses.length}.`);
  }
  const seat = (label: string, raw: unknown): SeatConfig => {
    const s = raw as Record<string, unknown> | null;
    if (!s || typeof s !== 'object') throw invalid(`${label} must have a runtime, a model and an effort.`);
    const max = { runtime: 40, ...SEAT_MAX };
    for (const f of ['runtime', 'model', 'effort'] as const) {
      if (typeof s[f] !== 'string' || !(s[f] as string).length || (s[f] as string).length > max[f]) throw invalid(`${label}: ${f} is required (at most ${max[f]} characters).`);
    }
    const v = { runtime: s.runtime as string, model: s.model as string, effort: s.effort as string };
    if (!RUNTIMES.includes(v.runtime)) throw invalid(`${label}: the runtime must be ${RUNTIMES.join(' or ')}, not "${v.runtime}".`);
    for (const f of ['model', 'effort'] as const) {
      if (!SAFE.test(v[f])) throw invalid(`${label}: ${f} may only contain letters, digits, ".", "_", ":" and "-", and must start with a letter or digit.`);
    }
    try {
      checkAgainstCatalog(det, v);
    } catch (e) {
      throw invalid(`${label}: ${(e as Error).message}`);
    }
    return v as SeatConfig;
  };
  const lens = (label: string, raw: unknown): LensConfig => {
    const l = raw as Record<string, unknown> | null;
    const v = seat(label, raw);
    if (!(LENSES as readonly unknown[]).includes(l!.lens)) throw invalid(`${label}: the lens must be ${LENSES.join(' or ')}.`);
    if (typeof l!.shadow !== 'boolean') throw invalid(`${label}: shadow must be true or false.`);
    return { ...v, lens: l!.lens as Lens, shadow: l!.shadow };
  };
  return {
    strong: { ...seat('Strong seat', o.strong), ...(count > 1 ? { count } : {}) },
    cheap: o.cheap.map((c, i) => seat(`Cheap seat ${i + 1}`, c)),
    ...(o.lenses !== undefined ? { lenses: lenses.map((c, i) => lens(`Lens seat ${i + 1}`, c)) } : {}),
  };
}

/** What a finished seat run used on average, for the expected cost next to the panel. */
export interface SeatAverage {
  runtime: string;
  model: string;
  effort: string;
  runs: number;
  tokens_in: number;
  tokens_out: number;
}

/**
 * Averages of the finished seat runs that reported tokens, per runtime, model and effort. Runs of every round count, so a
 * fix-delta round (small) pulls the average below a first round on a big diff. Input means every input token, cached ones
 * included: Codex reports them inside `input_tokens`, Claude apart (`tokens_cached`), so they are added for Claude runs, as
 * `seatInput` in scripts/review-eval/score.ts does.
 */
export async function seatAverages(ctx: Ctx): Promise<SeatAverage[]> {
  const rows = await query<{ runtime: string; model: string; effort: string; runs: number | string; tokens_in: number | string; tokens_out: number | string | null }>(
    ctx.pool,
    `SELECT runtime, model, effort, COUNT(*) AS runs, AVG(tokens_in + IF(runtime = 'claude-code', COALESCE(tokens_cached, 0), 0)) AS tokens_in, AVG(tokens_out) AS tokens_out FROM code_review_runs WHERE status = 'done' AND tokens_in IS NOT NULL GROUP BY runtime, model, effort ORDER BY runtime, model, effort`,
  );
  return rows.map((r) => ({ runtime: r.runtime, model: r.model, effort: r.effort, runs: Number(r.runs), tokens_in: Math.round(Number(r.tokens_in)), tokens_out: Math.round(Number(r.tokens_out ?? 0)) }));
}

/** The saved panel (or the default) with the seat names a review would use, for the Models page. */
export async function reviewPanelView(ctx: Ctx) {
  const { config, saved, updated_at } = await loadPanelConfig(ctx.pool);
  return {
    panel: config,
    seats: panelSeats(config).map((s) => s.seat),
    is_default: !saved,
    default_panel: configOf(DEFAULT_PANEL),
    max_cheap_seats: MAX_CHEAP_SEATS,
    max_strong_count: MAX_STRONG_COUNT,
    max_panel_seats: MAX_PANEL_SEATS,
    lenses: LENSES,
    averages: await seatAverages(ctx),
    updated_at,
  };
}

export async function setReviewPanel(ctx: Ctx, input: unknown) {
  const panel = validatePanel(await detectedRuntimes(ctx), input);
  await tx(ctx, async (conn) => {
    await exec(conn, `INSERT INTO settings (name, value, updated_at) VALUES ('review_panel', ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)`, [JSON.stringify(panel), ctx.clock.now()]);
    await emit(conn, ctx, { type: 'review_panel.changed', actor: 'client', payload: { panel } });
  });
  return reviewPanelView(ctx);
}

/** Back to DEFAULT_PANEL: the saved row is removed, so a later change of the default reaches this machine too. */
export async function resetReviewPanel(ctx: Ctx) {
  await tx(ctx, async (conn) => {
    await exec(conn, `DELETE FROM settings WHERE name = 'review_panel'`);
    await emit(conn, ctx, { type: 'review_panel.changed', actor: 'client', payload: { panel: configOf(DEFAULT_PANEL), reset: true } });
  });
  return reviewPanelView(ctx);
}
