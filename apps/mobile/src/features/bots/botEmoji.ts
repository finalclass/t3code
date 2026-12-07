// Fork: bots (see FORK.md). The Add bot picker's pasted emoji, by the web client's rule
// (apps/web/src/projectIconOptions.ts `firstEmoji`) without Intl.Segmenter, which Hermes lacks.

const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const FLAG = /^\p{Regional_Indicator}{2}$/u;
const KEYCAP = /^[#*0-9]️?⃣$/u;

/** Whether `code` joins the character before it into one emoji. */
function continuesEmoji(code: number, previous: number, index: number): boolean {
  return (
    code === 0xfe0f ||
    code === 0x20e3 ||
    (code >= 0x1f3fb && code <= 0x1f3ff) ||
    (code >= 0xe0020 && code <= 0xe007f) ||
    code === 0x200d ||
    previous === 0x200d ||
    // A flag is two regional indicators.
    (index === 1 &&
      code >= 0x1f1e6 &&
      code <= 0x1f1ff &&
      previous >= 0x1f1e6 &&
      previous <= 0x1f1ff)
  );
}

/**
 * The pasted text's first emoji, or null when it doesn't start with one: a pictograph with what
 * joins it, a flag, or a keycap such as 1️⃣. Letters, ideographs and punctuation are not emoji.
 */
export function firstEmoji(text: string): string | null {
  const points = Array.from(text.trim());
  const first = points[0];
  if (first === undefined) return null;
  let emoji = first;
  for (let index = 1; index < points.length; index += 1) {
    const point = points[index] ?? "";
    const previous = points[index - 1]?.codePointAt(0) ?? 0;
    if (!continuesEmoji(point.codePointAt(0) ?? 0, previous, index)) break;
    emoji += point;
  }
  if (!PICTOGRAPHIC.test(emoji) && !FLAG.test(emoji) && !KEYCAP.test(emoji)) return null;
  return emoji.length <= 32 ? emoji : null;
}
