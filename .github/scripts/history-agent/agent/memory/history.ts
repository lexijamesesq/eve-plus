import { hindsightSessions } from "@eve-plus/hindsight";
import { defineMemory } from "eve/memory";

export default defineMemory({
  description: "Find and read previous conversations.",
  scope: "self",
  provider: hindsightSessions(),
});
