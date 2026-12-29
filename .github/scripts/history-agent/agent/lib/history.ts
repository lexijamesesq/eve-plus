import { hindsightWithThoughts } from "@eve-plus/hindsight/thoughts";

export const live =
  process.env.HISTORY_THOUGHTS === "1" ? hindsightWithThoughts({ slot: "history" }) : undefined;
