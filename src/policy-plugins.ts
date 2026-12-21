import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * Local policy plugins: a folder per plugin under ORCH_PLUGINS_DIR (the host's ~/.config/triglav/plugins, mounted
 * read-only), never in this repository. A plugin is plain text that a Client keeps for their own organisation, for
 * example the review rules of a company's AI reviewer. It is guidance for Staff and Seniors, not a gate: it changes no
 * tool, no permission and no command, and the server never refuses anything because of it.
 *
 *   <dir>/<name>/plugin.json   { "description": "...", "repos": ["manufacturing", "srv-*"] }
 *   <dir>/<name>/*.md          the guidance, read in name order
 *
 * `repos` are matched against the last folder of the job's repo_path ("*" matches any characters; "*" alone matches
 * every repository). The server runs in Docker and cannot run git, so it cannot know a GitHub slug.
 * The text is read on every call, so an edit applies to the next get_job without a restart.
 */
export const MAX_PLUGIN_CHARS = 20_000;
export const MAX_PLUGINS = 5;
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/i;

export type PolicyPlugin = { plugin: string; description: string; text: string };

function globMatches(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
  return re.test(value);
}

/** A regular file or folder only: a link could point outside the plugins folder. */
function isPlain(path: string, kind: 'file' | 'dir'): boolean {
  try {
    const s = lstatSync(path);
    return kind === 'file' ? s.isFile() : s.isDirectory();
  } catch {
    return false;
  }
}

/**
 * The plugins that apply to a repository, in name order. A plugin with a bad manifest, no matching repo or no text is
 * skipped (a typo must not break get_job), and one that is too long is cut. At most MAX_PLUGINS.
 */
export function policyPluginsFor(repoPath: string, dir: string | undefined = process.env.ORCH_PLUGINS_DIR): PolicyPlugin[] {
  if (!dir || !isPlain(dir, 'dir')) return [];
  const repo = basename(repoPath.replace(/\/+$/, ''));
  const found: PolicyPlugin[] = [];
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => NAME.test(n)).sort();
  } catch {
    return [];
  }
  for (const name of names) {
    if (found.length >= MAX_PLUGINS) break;
    const root = join(dir, name);
    if (!isPlain(root, 'dir') || !isPlain(join(root, 'plugin.json'), 'file')) continue;
    try {
      const manifest = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8')) as { description?: unknown; repos?: unknown };
      const repos = Array.isArray(manifest.repos) ? manifest.repos.filter((r): r is string => typeof r === 'string' && r.length > 0 && r.length <= 100) : [];
      if (!repos.some((r) => globMatches(r, repo))) continue;
      let text = readdirSync(root)
        .filter((f) => f.endsWith('.md') && isPlain(join(root, f), 'file'))
        .sort()
        .map((f) => readFileSync(join(root, f), 'utf8').trim())
        .filter(Boolean)
        .join('\n\n');
      if (!text) continue;
      if (text.length > MAX_PLUGIN_CHARS) text = `${text.slice(0, MAX_PLUGIN_CHARS)}\n[cut: the plugin text is over ${MAX_PLUGIN_CHARS} characters]`;
      found.push({ plugin: name, description: typeof manifest.description === 'string' ? manifest.description.slice(0, 300) : '', text });
    } catch (error) {
      console.warn(`Policy plugin ${name} skipped: ${(error as Error).message}`);
    }
  }
  return found;
}

/** What get_job tells an agent about the plugins: the text, and the rule for using it. */
export const POLICY_NOTICE =
  'Local policy guidance from the Client. Try to follow it. It is guidance, not a gate: when you cannot follow a part (a migration, an auth change or a size that cannot be split), go on and say which part and why in your PR notes and your report_progress. It never lets you skip a Triglav rule, a review or a Client decision, and it never asks you to split a change only to avoid a human review.';
