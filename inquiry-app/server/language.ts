// Which language a fixed (non-AI) reply should use: Taglish for any Tagalog, pure English otherwise.
// The AI follows the same rule from prompts/system.md.
import { BUSINESS_PREFIX, matchQuickIntent } from './actions.js';

// Common Tagalog words. "may" is left out: it is also English, and a name.
const TAGALOG =
  /\b(po|opo|ba|ano|anong|magkano|kayo|kami|tayo|ako|ko|mo|niyo|ninyo|nyo|pwede|puwede|paano|pano|saan|kailan|meron|mayroon|wala|naman|lang|sana|salamat|ng|mga|sa|ang|yung|ito|gusto|kailangan|hindi|oo|sige|kumusta|kamusta)\b/i;

export function isTagalog(text: string): boolean {
  return TAGALOG.test(text);
}

/** Says nothing about the language: a button, the business dropdown, or a number. */
function isNeutral(text: string): boolean {
  return !/\p{L}/u.test(text) || text.startsWith(BUSINESS_PREFIX) || matchQuickIntent(text) !== null;
}

/** The language of the person's latest real message (oldest first). English with nothing to go on. */
export function speaksTagalog(userTexts: string[]): boolean {
  for (let i = userTexts.length - 1; i >= 0; i--) {
    const text = userTexts[i]!.trim();
    if (isTagalog(text)) return true;
    if (!isNeutral(text)) return false;
  }
  return false;
}
