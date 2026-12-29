import { hindsightSessions } from "@eve-plus/hindsight";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

export default defineMemory({
  description: "Find and read previous conversations.",
  scope: byPrincipal,
  provider: hindsightSessions(),
});
