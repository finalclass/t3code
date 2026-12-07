import { describe, expect, it } from "vite-plus/test";

import { firstEmoji } from "./botEmoji";

describe("firstEmoji", () => {
  it.each([
    ["🤖", "🤖"],
    ["  🚀 rocket", "🚀"],
    ["1️⃣", "1️⃣"],
    ["#⃣", "#⃣"],
    ["©️", "©️"],
    ["❤️ love", "❤️"],
    ["👍🏽", "👍🏽"],
    ["👩‍💻", "👩‍💻"],
    ["🇵🇱🇩🇪", "🇵🇱"],
  ])("takes %j as %j", (text, emoji) => {
    expect(firstEmoji(text)).toBe(emoji);
  });

  it.each(["", "  ", "a", "中", "中文", "—", "1", "12", "#", "Ąb", "…", "→ x"])(
    "refuses %j",
    (text) => {
      expect(firstEmoji(text)).toBeNull();
    },
  );
});
