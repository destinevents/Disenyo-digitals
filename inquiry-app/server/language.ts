// Which language a fixed (non-AI) reply should use: Taglish for any Tagalog, pure English otherwise.
// The AI follows the same rule from prompts/system.md and prompts/client.md.
import { BUSINESS_PREFIX, matchQuickIntent } from './actions.js';

// Common Tagalog words. "may" is left out: it is also English, and a name.
const TAGALOG =
  /\b(po|opo|ba|ano|anong|magkano|kayo|kami|tayo|ako|ko|mo|niyo|ninyo|nyo|pwede|puwede|paano|pano|saan|kailan|meron|mayroon|wala|naman|lang|sana|salamat|ng|mga|sa|ang|yung|ito|gusto|kailangan|hindi|oo|sige|kumusta|kamusta)\b/i;

export function isTagalog(text: string): boolean {
  return TAGALOG.test(text);
}

// A function, not a constant: actions.ts and this file use each other.
function isDisenyoButton(text: string): boolean {
  return text.startsWith(BUSINESS_PREFIX) || matchQuickIntent(text) !== null;
}

/**
 * The language of the person's latest real message (oldest first). Tapped buttons and bare numbers
 * say nothing about it. English with nothing to go on.
 */
export function speaksTagalog(userTexts: string[], isButton: (text: string) => boolean = isDisenyoButton): boolean {
  for (let i = userTexts.length - 1; i >= 0; i--) {
    const text = userTexts[i]!.trim();
    if (isTagalog(text)) return true;
    if (/\p{L}/u.test(text) && !isButton(text)) return false;
  }
  return false;
}
