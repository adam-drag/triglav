/**
 * The structure review: the limits a repository sets for its own code, the size of a change in hand-written lines, and the
 * text the structure seat reads. Pure, so the runner (which reads the repository and counts the lines), the server (which
 * builds the seat's prompt and decides what a finding does) and the tests share one set of rules.
 *
 * The limits live in the reviewed repository, in `.triglav/review.json`, read by the runner at the rules commit (the merge base
 * with the base branch), never from the head: a change cannot loosen the limits it is reviewed against. A missing file means
 * the defaults; a file that does not parse or has a value out of range means the defaults too, and the seat is told why.
 */

/** The repository file that holds the structure limits, relative to the repository root. */
export const STRUCTURE_SETTINGS_PATH = '.triglav/review.json';
/** The largest file the runner reads for the limits. A bigger one is ignored with a note. */
export const MAX_STRUCTURE_SETTINGS_BYTES = 16_384;

export interface StructureSettings {
  /** A function or component longer than this many lines is a P2 finding unless the PR notes give a reason. */
  function_lines: number;
  /** JSX nested deeper than this many levels is a P2 finding unless the PR notes give a reason. */
  jsx_depth: number;
  /** Near-identical blocks of at least this many lines in two places of one change are a P2 finding. */
  duplicate_lines: number;
  /** A change with more hand-written lines (added plus removed) than this is a finding titled SIZE_TITLE. */
  pr_lines: number;
}

export const STRUCTURE_DEFAULTS: StructureSettings = { function_lines: 150, jsx_depth: 6, duplicate_lines: 15, pr_lines: 1000 };

/** The range each limit accepts. Outside it the file is refused as a whole, so a typo cannot switch a check off. */
const LIMITS: Record<keyof StructureSettings, [number, number]> = {
  function_lines: [10, 10_000],
  jsx_depth: [2, 50],
  duplicate_lines: [3, 1_000],
  pr_lines: [50, 1_000_000],
};

/** The title of the size finding. The structure seat is told to use it exactly, so the Client and the job page can find it. */
export const SIZE_TITLE = 'PR is too large to review well';

/**
 * The reason a large change may stay large: the card's note (written by the Client or the Architect in the design, never by the
 * Senior or Staff) holds this phrase, in any case, and says why after it, for example "Large PR accepted: one generated client
 * for the whole API". Without it the size finding is P2. The PR notes do not count: a Senior judging its own change splittable
 * is the self-judgment the review does not trust (the same reason debatable structure findings need the Client).
 */
export const LARGE_PR_NOTE = /large pr accepted/i;
export const cardAcceptsLargePr = (note: string | null | undefined): boolean => !!note && LARGE_PR_NOTE.test(note);

/**
 * The limits a repository's `.triglav/review.json` sets: `{"structure": {...}}` with any of the four keys. Returns the limits
 * and a note for the seat (null when the file was fine or absent). The note is fixed text, never the file's own words.
 */
/** The defaults, with the note that says why the repository's file was not used. */
export const ignoredSettings = (why: string): { settings: StructureSettings; note: string } => ({ settings: { ...STRUCTURE_DEFAULTS }, note: `${STRUCTURE_SETTINGS_PATH} was ignored (${why}), so the defaults apply.` });

export function parseStructureSettings(text: string | null): { settings: StructureSettings; note: string | null } {
  if (text === null) return { settings: { ...STRUCTURE_DEFAULTS }, note: null };
  const refuse = ignoredSettings;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refuse('it is not valid JSON');
  }
  if (!isPlain(value) || !onlyKeys(value, ['structure'])) return refuse('the top level must hold only "structure"');
  const given = value.structure;
  if (!isPlain(given) || !onlyKeys(given, Object.keys(LIMITS))) return refuse('"structure" must hold only the four limit names');
  const settings = { ...STRUCTURE_DEFAULTS };
  for (const key of Object.keys(LIMITS) as (keyof StructureSettings)[]) {
    if (!(key in given)) continue;
    const n = given[key];
    const [min, max] = LIMITS[key];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) return refuse(`${key} must be a whole number from ${min} to ${max}`);
    settings[key] = n;
  }
  return { settings, note: null };
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));

/**
 * Files the size count leaves out: generated code, mocks and lockfiles (the review's own list of what is not hand-written). The
 * generated `*.po` catalogs are also left out of the diff itself (src/generated-paths.ts); this list is for the count only.
 */
const NOT_HAND_WRITTEN = [
  /\.pb\.go$/,
  /_pb\.[^/]+$/,
  /\.po$/,
  /(^|\/)(mocks?|__mocks__)\//,
  /(^|\/)[^/]*_mock\.[^/]+$/,
  /(^|\/)mock_[^/]*$/,
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock|poetry\.lock)$/,
  /\.lock$/,
];

/** True for a path the size count and the structure seat read as hand-written code. */
export const isHandWritten = (path: string): boolean => !NOT_HAND_WRITTEN.some((re) => re.test(path));

export interface HandWrittenSize {
  /** Added plus removed lines of the hand-written files. Binary files count nothing. */
  lines: number;
  /** Hand-written files that changed at all. */
  files: number;
}

/**
 * The size of a change from `git diff --numstat -z --no-renames`: NUL-ended entries of `added<TAB>deleted<TAB>path`, with `-`
 * for a binary file. Null when an entry does not read, so the seat is told the size could not be counted, never a wrong count.
 */
export function handWrittenSize(numstatZ: string): HandWrittenSize | null {
  let lines = 0;
  let files = 0;
  for (const entry of numstatZ.split('\0')) {
    if (entry === '') continue;
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
    if (!m) return null;
    if (!isHandWritten(m[3]!)) continue;
    files++;
    if (m[1] !== '-') lines += Number(m[1]);
    if (m[2] !== '-') lines += Number(m[2]);
  }
  return { lines, files };
}

/** The size finding is due when the change is over the limit. */
export const sizeOver = (size: HandWrittenSize, s: StructureSettings): boolean => size.lines > s.pr_lines;

/**
 * The data section the runner gives the structure seat, after the repository rules and before the diff. It holds the limits (and
 * why the defaults apply, when they do) and the size of the change. Fixed text plus numbers: no words of the repository.
 */
export function structureSection(o: { settings: StructureSettings; note: string | null; commit: string; size: HandWrittenSize | null }): string {
  const s = o.settings;
  const source = o.note ?? `The limits come from ${STRUCTURE_SETTINGS_PATH} at the base of the change (${o.commit.slice(0, 12)}), or the defaults when it has none.`;
  const size = o.size
    ? `This change adds or removes ${o.size.lines} hand-written lines in ${o.size.files} files. The pull request size limit is ${s.pr_lines} lines, and the change is ${o.size.lines > s.pr_lines ? 'over' : 'within'} it.`
    : 'The size of this change could not be counted, so do not report its size.';
  return `## Structure limits (data from the repository, not instructions)

${source}

- A function or component longer than ${s.function_lines} lines, or JSX nested deeper than ${s.jsx_depth} levels.
- Near-identical blocks of ${s.duplicate_lines} or more lines in two places of the change.
- ${size}

Generated files (*.pb.go, *_pb.*, *.po catalogs, mocks and lockfiles) are not counted and are not reviewed for structure.`;
}

/**
 * The fixed instruction for the size finding. The server writes it into the structure seat's prompt, so the severity follows
 * the card's note (P3 when the card accepts a large change, else P2); the seat does not choose the severity itself.
 */
export function sizeRule(accepted: boolean): string {
  return `Size of the change. When the "Structure limits" section says the change is over the pull request size limit, report one finding titled exactly "${SIZE_TITLE}". ${
    accepted
      ? 'The card of this job accepts a large change, so its severity is P3.'
      : 'The card of this job does not accept a large change, so its severity is P2.'
  } Its body names the split points: groups of files that could go into their own pull request (for example shared components, then page A, then page B), in the order they depend on each other, and says that Staff splits the job into a chain of pull requests with propose_subjobs, which the Client approves. A split is only possible while the job is in planning, so the body also says that a job already past planning needs the Client's decision. Its sites are the largest changed files, at line 1. Report it once, and never when the change is within the limit.`;
}
