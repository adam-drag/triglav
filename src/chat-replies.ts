import { assertNoSecrets, invalid } from './lib.ts';

/**
 * The checks of suggest_replies, shared by the Architect's tool and the Operator's (D10 of the replies-fix card). No file here
 * imports a chat module, so both tool files and the tests can use it.
 */

/** The most one-click replies a call offers, and the longest one, in characters (C-suggest-replies). */
export const REPLIES_MAX = 4;
export const REPLY_MAX = 200;
/**
 * Characters a reply may not hold: controls and line breaks (\p{Cc}), every format character (\p{Cf}: zero-width and invisible
 * characters, direction marks, bidi overrides and isolates, tag characters), and U+2028/2029. The joiners (U+200C, U+200D)
 * stay allowed: emoji and some scripts need them. Invisible glyphs outside \p{Cf} (a Hangul filler, a braille blank) are not
 * refused.
 */
const REPLY_BAD = /(?![\u200C\u200D])[\p{Cc}\p{Cf}]|[\u2028\u2029]/u;

/**
 * The replies a call stores, trimmed (an empty list is allowed: it takes the buttons back), or the reason the call is refused. The reason is text the Architect reads, so it says
 * what to change. Nothing is stored when one reply is refused. assertNoSecrets is best-effort: it matches the known shapes.
 */
export function checkReplies(raw: string[]): string[] {
  const refuse = (message: string): never => {
    throw invalid(`${message} Nothing was stored.`);
  };
  if (raw.length > REPLIES_MAX) refuse(`Give 0 to ${REPLIES_MAX} replies, not ${raw.length}.`);
  return raw.map((r, n) => {
    const label = `Reply ${n + 1}`;
    // Checked before trimming: a trailing line break is a line break, not a space to drop.
    if (REPLY_BAD.test(r)) refuse(`${label} holds a line break, a control or format character (such as a zero-width or bidi mark). Write it as one plain line.`);
    const text = r.trim();
    // A reply of joiners alone shows nothing, so it is empty too.
    if (!text.replace(/[‌‍]/g, '').trim()) refuse(`${label} is empty.`);
    const length = Array.from(text).length;
    if (length > REPLY_MAX) refuse(`${label} is ${length} characters; the limit is ${REPLY_MAX}.`);
    try {
      assertNoSecrets(text);
    } catch {
      refuse(`${label} looks like a credential. Never put one in a reply.`);
    }
    return text;
  });
}
