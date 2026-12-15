import { createHash } from 'node:crypto';

/**
 * Answers a repeated Architect read with one line instead of the same text again. Every result an Architect reads stays in its
 * conversation until it compacts, and every later model call reads it again: in one initiative (ideal-run-rate-2, 2026-12) 57%
 * of the tool result text was the same call with the same arguments, returning what the conversation already held.
 *
 * The memo belongs to one process and is cleared when the conversation compacts, because the earlier result is gone from the
 * conversation then. A call made right after the note gets the full text, so an Architect that lost the earlier result (or
 * does not trust it) asks once more and has it.
 */
export const UNCHANGED_NOTE = 'Unchanged: the same text as your last call of this tool with these arguments, which is in your conversation. A summary of your conversation does not hold it: if your conversation was summarised since, or you need the full text, call again.';

/** The most results remembered. A longer list forgets the oldest, which only means a full answer. */
export const REPEAT_READS_MAX = 500;

/** The same key for the same arguments, whatever order the model wrote them in. */
export function readKey(tool: string, args: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  return `${tool} ${JSON.stringify(sorted(args ?? {}))}`;
}

export class RepeatReads {
  private seen = new Map<string, { hash: string; noted: boolean }>();

  /** The note to send instead of `text`, or null when `text` goes as it is. */
  answer(key: string, text: string): string | null {
    const hash = createHash('sha256').update(text).digest('hex');
    const last = this.seen.get(key);
    this.seen.delete(key);
    // A note answers a repeat once; the call after a note gets the full text, which starts the count again.
    const note = last !== undefined && last.hash === hash && !last.noted;
    this.seen.set(key, { hash, noted: note });
    if (this.seen.size > REPEAT_READS_MAX) this.seen.delete(this.seen.keys().next().value!);
    return note ? UNCHANGED_NOTE : null;
  }

  clear() {
    this.seen.clear();
  }
}

/** The memo of each Architect chat's server tools. It is in memory: a server restart forgets it, which only means full answers. */
const architects = new Map<string, RepeatReads>();

export function architectReads(chatId: string): RepeatReads {
  let r = architects.get(chatId);
  if (!r) architects.set(chatId, (r = new RepeatReads()));
  return r;
}

/** A new process for the chat, or its conversation compacted: nothing earlier can be pointed to. */
export function forgetArchitectReads(chatId: string) {
  architects.delete(chatId);
}
