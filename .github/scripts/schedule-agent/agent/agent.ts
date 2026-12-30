import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

export default defineAgent({
  defaultTools: false,
  model: mockModel(({ lastUserMessage, toolResults }) => {
    if (lastUserMessage === "Check the proof.") return "Checking now.";
    if (!toolResults.length)
      return {
        toolCalls: [
          {
            name: "schedule__reminders__create",
            input: {
              name: "proof",
              expression: { type: "delay", minutes: 1 },
              payload: { note: "Check the proof." },
            },
          },
        ],
      };
    return JSON.stringify(toolResults.at(-1)?.output);
  }),
});
