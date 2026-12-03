// The reply buttons of the chat log: plain text only, Architect and Operator chats, hidden while the agent works. The full click is
// in e2e/architect-replies.spec.ts; the click guard is clickReply, tested at the end of this file.
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ARCHITECT_CHATS, ChatLog, OPERATOR_CHATS, clickReply, isFollowing, isNewClientMessage } from './chat.tsx';

type Chat = Parameters<typeof ChatLog>[0]['chat'];

function chat(over: Partial<Record<'base' | 'state' | 'replies' | 'messages', unknown>> = {}): Chat {
  return { messages: [], partial: '', state: 'idle', actions: {}, replies: null, base: ARCHITECT_CHATS, ...over } as unknown as Chat;
}

const send = async () => undefined;
const render = (c: Chat, withSend: boolean = true) => renderToStaticMarkup(<ChatLog chatId="cht_x" chat={c} who="The Architect" reply={withSend ? send : undefined} />);
const buttons = (html: string) => html.match(/data-testid="suggested-reply"/g)?.length ?? 0;

describe('suggested replies in the chat log', () => {
  it('shows one button per reply with its full text, as plain text', () => {
    const full = 'x'.repeat(200);
    const html = render(chat({ replies: ['[x](http://a)', '<img src=x onerror="alert(1)">', full] }));
    expect(buttons(html)).toBe(3);
    // The text is escaped, never parsed: no link, no image, no injected element.
    expect(html).toContain('[x](http://a)');
    expect(html).toContain('&lt;img src=x onerror=');
    expect(html).not.toMatch(/<a[\s>]/);
    expect(html).not.toMatch(/<img[\s>]/);
    expect(html).toContain(full);
  });

  it('shows the buttons on an Operator chat too', () => {
    expect(buttons(render(chat({ base: OPERATOR_CHATS, replies: ['Yes', 'No'] })))).toBe(2);
  });

  it('hides the buttons while the Architect is working, and when there are none', () => {
    expect(buttons(render(chat({ state: 'working', replies: ['Yes'] })))).toBe(0);
    expect(buttons(render(chat({ replies: null })))).toBe(0);
    expect(buttons(render(chat({ replies: [] })))).toBe(0);
  });

  it('shows nothing without a send function, so a click always has one to call', () => {
    expect(buttons(render(chat({ replies: ['Yes'] }), false))).toBe(0);
  });
});

// A real click needs a DOM, which the web tests do not have, so the click guard is a plain function. run has the same contract
// as useAction.run: true when fn resolved, false when it rejected (the component shows that error from useAction).
const runLike = (fn: () => Promise<unknown>) => fn().then(() => true, () => false);

describe('clicking a suggested reply', () => {
  it('sends the text once and reports sent when the send resolves', async () => {
    const send = vi.fn(async (_text: string) => undefined);
    expect(await clickReply('Use the app host', false, false, runLike, send)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('Use the app host');
  });

  it('sends nothing once a reply was sent, or while a send is in flight', async () => {
    const send = vi.fn(async (_text: string) => undefined);
    expect(await clickReply('Yes', true, false, runLike, send)).toBe(false);
    expect(await clickReply('Yes', false, true, runLike, send)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not mark the buttons sent when the send rejects, so they stay enabled', async () => {
    const send = vi.fn(async (_text: string) => {
      throw new Error('offline');
    });
    expect(await clickReply('Yes', false, false, runLike, send)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('isNewClientMessage', () => {
  it('is not a send before the history has loaded, or on the first run after it', () => {
    expect(isNewClientMessage(undefined, 5, true)).toBe(false);
    expect(isNewClientMessage(null, 5, false)).toBe(false);
  });
  it('counts the first Client message of a chat that had none, and a later one', () => {
    expect(isNewClientMessage(null, 5, true)).toBe(true);
    expect(isNewClientMessage(5, 6, true)).toBe(true);
  });
  it('does not count the same message again, or a chat with none', () => {
    expect(isNewClientMessage(5, 5, true)).toBe(false);
    expect(isNewClientMessage(null, null, true)).toBe(false);
  });
});

describe('isFollowing', () => {
  it('follows within 40 px of the end, judged against the height before new text grew the log', () => {
    expect(isFollowing(1000, 1030, 543, 457)).toBe(true);
    expect(isFollowing(1000, 1030, 400, 457)).toBe(false);
  });
  it('keeps following when the content got shorter and the browser clamped the position to the new end', () => {
    // 1000 tall, at the end (543); the content shrinks to 800 and the position clamps to 343.
    expect(isFollowing(1000, 800, 343, 457)).toBe(true);
  });
});
