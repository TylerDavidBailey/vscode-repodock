import { describe, expect, it } from 'vitest';
import { withoutLinks } from '../../src/core/messages';

/** The pattern VS Code finds links in a notification with (`parseLinkedText`). */
const LINK = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^)\s]+)(?: (["'])(.+?)(\3))?\)/i;

describe('withoutLinks', () => {
  it.each([
    '[Click me](command:workbench.action.closeWindow)',
    'two: [a](https://example.com) and [b](file:///etc/passwd "title")',
    'nested [[a](command:x)](command:y)',
  ])('leaves no link in %s', (message) => {
    expect(message).toMatch(LINK);
    expect(withoutLinks(message)).not.toMatch(LINK);
  });

  it('changes nothing else', () => {
    const message = 'RepoDock could not open api [old] (copy): ~/code/api no longer exists.';
    expect(withoutLinks(message)).toBe(message);
  });
});
