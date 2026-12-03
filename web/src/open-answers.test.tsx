// The answer buttons of an open decision: a choice and the recommendation are the Architect's text, so they show as text, never as markup.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AnswerForm } from './initiatives.tsx';

const evil = '<img src=x onerror=alert(1)>';
const send = async () => undefined;

describe('AnswerForm', () => {
  it('shows a choice as text and offers Accept recommendation and an own answer', () => {
    const html = renderToStaticMarkup(<AnswerForm b={{ id: 'O-1', choices: [evil, 'Plain'], rec: evil }} send={send} reload={() => undefined} />);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toMatch(/<img[\s>]/);
    expect(html.match(/data-testid="answer-choice"/g)?.length).toBe(2);
    expect(html).toContain('Accept recommendation');
    expect(html).toContain('Answer in my own words');
  });

  it('hides Accept recommendation when the block has none', () => {
    const html = renderToStaticMarkup(<AnswerForm b={{ id: 'O-1', choices: ['A'] }} send={send} reload={() => undefined} />);
    expect(html).not.toContain('Accept recommendation');
  });
});
