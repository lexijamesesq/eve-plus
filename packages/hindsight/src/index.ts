import { type Options, provider } from "./provider.js";

/** Scoped conversation history. Document saving, recall and recovery are opt-in. */
export function hindsightSessions(options: Options = {}) {
  return provider(options);
}
