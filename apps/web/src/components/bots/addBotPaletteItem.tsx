import type { useGT } from "gt-react";
import { BotIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";
import { openAddBotDialog } from "./AddBotDialog";

export function addBotPaletteItem(gt: ReturnType<typeof useGT>): CommandPaletteActionItem {
  return {
    kind: "action",
    value: "action:add-bot",
    searchTerms: ["add bot", "new bot", "create bot", "coordinator", "agent"],
    title: gt("Add bot"),
    icon: <BotIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      openAddBotDialog();
    },
  };
}
