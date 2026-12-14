/**
 * Generated files that a review leaves out (the triglav-code-review skill). Mitti's gettext catalogs (`*.po`, written by
 * @lingui/cli) run to tens of thousands of lines that nobody reads, and they blow up a review's diff, its size cap and the
 * context of every agent that opens them. The runner's diff excludes these with git's pathspec magic, and the guide cards
 * and the reviewer prompt tell agents to leave them alone. Pure, so the runner, the prompt and the tests share one list.
 */
export const GENERATED_PATHSPEC = [':(exclude,glob)**/*.po'] as const;
