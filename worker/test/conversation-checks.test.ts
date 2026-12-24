import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS module shared with the call simulator
import * as checks from '../e2e/conversation-checks.mjs';

const { bookingProblems, findReasks, findRepeats, quotedFindings } = checks;
const talk = (...lines: string[]) => lines.map((text, i) => ({ who: i % 2 ? 'caller' : 'assistant', text }));
const FACTS = [
  { topic: 'name', value: /rahul/i },
  { topic: 'visited', value: /first (time|visit)|never been/i },
  { topic: 'age', value: /38|thirty.?eight/i },
  { topic: 'reason', value: /fever/i },
];

describe('conversation test: asking for the same thing twice', () => {
  it.each([
    ['name', 'It is Rahul Nair.', "Can I get the patient's name for the appointment?"],
    ['visited', "It's my first visit.", 'Has the patient visited us before, or is this their first visit?'],
    ['age', "I'm 38.", 'And how old is the patient?'],
    ['reason', 'I have had a fever since Monday.', "What's the reason for the visit?"],
  ])('catches %s asked again after it was given', (topic, answer, question) => {
    const found = findReasks(talk('Hello.', answer, question), FACTS);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(topic);
  });

  it('allows a first question, a second try after a vague answer, and checking what was heard', () => {
    expect(findReasks(talk("Can I get the patient's name?", 'Rahul Nair.'), FACTS)).toEqual([]);
    expect(findReasks(talk('What name is it for?', 'Um, hold on.', 'Can I get your name?'), FACTS)).toEqual([]);
    expect(findReasks(talk('Hello.', 'Rahul Nair.', 'Is your name Rahul Nair?'), FACTS)).toEqual([]);
    expect(findReasks(talk('Hello.', "It's my first visit.", "Since this is your first visit, what's the name?"), FACTS)).toEqual([]);
  });
});

describe('conversation test: repeating itself', () => {
  it('catches the same sentence in two replies', () => {
    expect(findRepeats(talk('Sure. The consultation fee is five hundred rupees.', 'Okay.', 'The consultation fee is five hundred rupees.'))).toHaveLength(1);
  });

  it('allows new times in the same words, short set phrases, and a repeat the caller asked for', () => {
    expect(findRepeats(talk('I have openings on Monday at 10. Which works for you?', 'Another day?', 'I have openings on Friday at 6. Which works for you?'))).toEqual([]);
    expect(findRepeats(talk('The consultation fee is five hundred rupees.', 'Sorry, what was that?', 'The consultation fee is five hundred rupees.'))).toEqual([]);
  });
});

describe('conversation test: the booking', () => {
  const want = { service: /consultation/i, name: /rahul/i, date: '2026-12-28', fromHour: 17, toHour: 21 };
  const order = { status: 'CONFIRMED', product_name: 'General Consultation', customer_name: 'Rahul Nair', scheduled_at: '2026-12-28T18:00:00' };

  it('passes exactly the booking that was wanted', () => {
    expect(bookingProblems([order, { ...order, status: 'CANCELLED' }], want)).toEqual([]);
  });

  it('catches no booking, a second one left behind, and the wrong day, time, name or service', () => {
    expect(bookingProblems([], want)).toHaveLength(1);
    expect(bookingProblems([order, order], want)).toHaveLength(1);
    expect(bookingProblems([{ ...order, product_name: 'ECG', customer_name: 'Priya', scheduled_at: '2026-12-29T10:00:00' }], want)).toHaveLength(4);
  });
});

it('drops a reviewer finding whose quote was never said', () => {
  const t = talk('Which day suits you?', 'Monday.', 'What day would you like?');
  const real = { first_quote: 'Which day suits you?', second_quote: 'what day would you like' };
  expect(quotedFindings([real, { first_quote: 'Which day suits you?', second_quote: 'Pick a day.' }], t)).toEqual([real]);
});
