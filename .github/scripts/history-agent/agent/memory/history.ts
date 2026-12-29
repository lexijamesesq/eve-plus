import { hindsightSessions } from "@eve-plus/hindsight";
import { defineMemory } from "eve/memory";
import { live } from "../lib/history";

export default defineMemory({
  description: "Find and read previous conversations.",
  scope: "self",
  provider: live?.provider ?? hindsightSessions(),
});
