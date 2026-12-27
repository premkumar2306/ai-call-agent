import { describe, expect, it } from 'vitest';
import { conversationOver } from '../src/services/call-end';

const over = (caller: string, reply: string, lang = 'en') => conversationOver(caller, reply, lang);

describe('conversationOver (sectors.auto_hangup)', () => {
  it('ends on the closings heard on real calls', () => {
    expect(over('No. Disconnect.', 'Thank you, Sam. Have a good day.')).toBe(true);
    expect(over("That's it. Thank you.", "You're welcome, Sam. See you at 1:30 today.")).toBe(true);
    expect(over("No. That's it. Thank you.", "You're welcome, Victor. Have a great day.")).toBe(true);
    expect(over('No.', "Thanks for calling JAS Dental, Victor. Take care, and we'll see you Friday.")).toBe(true);
    expect(over('Please hang up', 'Of course.')).toBe(true);
  });
  it('stays on the line while anything is open', () => {
    expect(over('No.', 'Thanks. How old is the patient?')).toBe(false);
    expect(over('Thank you.', "You're welcome. Anything else I can help with?")).toBe(false);
    expect(over('No.', 'Your cleaning is booked for tomorrow.')).toBe(false);
    expect(over('What time is it, thanks?', 'We are open until six. See you then.')).toBe(false);
    expect(over("Don't hang up", 'I am still here.')).toBe(false);
    expect(over('Why did you disconnect', 'Sorry about that.')).toBe(false);
    expect(over('Tomorrow works.', 'See you tomorrow.')).toBe(false);
    expect(over('Bye', '')).toBe(false);
  });
  it('ends when the caller declines more help, whatever the goodbye sounds like', () => {
    const asked = "You're all set, Sam. Anything else I can help with?";
    for (const c of ['No, thank you.', 'No.', "Nope, that's all, thanks so much.", 'That\u2019s it.', "No, I'm good."])
      expect([c, conversationOver(c, "You're welcome, Sam.", 'en', asked)]).toEqual([c, true]);
    expect(conversationOver('No, what are your hours', 'We are open until six.', 'en', asked)).toBe(false);
    expect(conversationOver('Okay.', 'Great.', 'en', asked)).toBe(false);
    expect(conversationOver('No.', 'Your booking is unchanged.', 'en', 'Shall I cancel it?')).toBe(false);
  });
  it('is English only', () => expect(over('Bye', 'Goodbye!', 'hi')).toBe(false));
});
