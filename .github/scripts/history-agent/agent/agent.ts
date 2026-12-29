import { defineAgent } from "eve";
import { mockModel } from "eve/evals";
import { live } from "./lib/history";

export default defineAgent({
  experimental: { harness: live?.harness },
  model: mockModel(({ messages, toolResults }) => {
    if (!live) return "Noted.";
    if (!toolResults.length) return { toolCalls: [{ name: "history__browse", input: {} }] };
    const hint = messages.find(
      (m) => m.role === "user" && m.text.includes("Hindsight thought #12"),
    );
    return hint?.text.includes("Release the sample")
      ? "Earlier advice superseded. Holding."
      : "No suggestion.";
  }),
});
