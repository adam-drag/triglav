import type { Ctx } from './context.ts';
import { type BuildkiteJobView, type BuildkiteSource, logTail, parseBuildUrl } from './buildkite.ts';
import { AppError, forbidden, notFound } from './lib.ts';

/**
 * The read behind the buildkite_build tool (Staff, Senior and Architect). A build link gives the build's state and the jobs; a
 * failed job's log tail (the end of the log, where the error is) comes with it, up to MAX_LOGS jobs. A link with a job fragment
 * reads that job only. Every string Buildkite returns is quoted as data.
 */

/** The most failed jobs whose logs one read returns; the rest are named, so the caller can ask for one by its link. */
export const MAX_LOGS = 3;

/** One Buildkite text as data: a name, then the text, with a closing tag inside it defused so it cannot end the quote early. */
export function quotedBuildkite(name: string, text: unknown): string {
  const defused = String(text ?? '').replace(/<\/buildkite_text/gi, '&lt;/buildkite_text');
  return `<buildkite_text name="${name}">\n${defused}\n</buildkite_text>`;
}

const failed = (j: BuildkiteJobView) => j.state === 'failed' || j.state === 'broken' || (j.exit_status !== null && j.exit_status !== 0);

function sourceOrThrow(ctx: Ctx): BuildkiteSource {
  if (!ctx.buildkite) throw new AppError('buildkite_unavailable', 'Buildkite is not set up on this server (BUILDKITE_API_TOKEN is not set).', 503);
  return ctx.buildkite;
}

/** The build, its jobs, and the log tails of its failed jobs (or of the one job the link names). */
export async function readBuildkiteBuild(ctx: Ctx, url: string) {
  const source = sourceOrThrow(ctx);
  const ref = parseBuildUrl(url);
  if (ctx.buildkiteOrgs.length && !ctx.buildkiteOrgs.includes(ref.org)) {
    throw forbidden(`Buildkite organization ${JSON.stringify(ref.org)} is not one the Client allows Triglav to read (BUILDKITE_ORGS).`);
  }
  const build = await source.build(ref.org, ref.pipeline, ref.number);
  let picked: BuildkiteJobView[];
  if (ref.job !== null) {
    picked = build.jobs.filter((j) => j.id === ref.job);
    if (picked.length === 0) throw notFound('That job is not in this build.');
  } else {
    picked = build.jobs.filter(failed).slice(0, MAX_LOGS);
  }
  const logs = [];
  // One call at a time: Buildkite limits calls per minute, and a build has a few failed jobs at most.
  for (const j of picked) {
    const text = await source.jobLog(ref.org, ref.pipeline, ref.number, j.id);
    const tail = logTail(text);
    logs.push({
      job_id: j.id,
      name: quotedBuildkite('job_name', j.name ?? ''),
      state: j.state,
      exit_status: j.exit_status,
      log_chars: tail.total_chars,
      log_cut: tail.cut,
      log: quotedBuildkite('job_log', tail.text),
    });
  }
  const failedCount = build.jobs.filter(failed).length;
  return {
    org: ref.org,
    pipeline: ref.pipeline,
    number: build.number,
    state: build.state,
    branch: build.branch,
    commit: build.commit,
    message: quotedBuildkite('build_message', build.message),
    url: build.web_url ?? url,
    jobs: build.jobs.map((j) => ({ id: j.id, name: quotedBuildkite('job_name', j.name ?? ''), state: j.state, exit_status: j.exit_status })),
    failed_jobs: failedCount,
    logs,
    note: ref.job === null && failedCount > logs.length ? `Only the logs of the first ${MAX_LOGS} failed jobs are read. Give the link of another failed job (its #job id) to read it.` : null,
  };
}
