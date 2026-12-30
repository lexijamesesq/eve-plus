import { defineChannel, GET } from "eve/channels";

type Inbox = { thread: string };
export default defineChannel<Inbox, Inbox, Inbox, Inbox>({
  routes: [GET("/ready", async () => new Response(null, { status: 204 }))],
  context: (state) => state,
  state: { thread: "" },
  async receive({ message, target, ...options }, { from }) {
    if (
      target.thread !== "request" &&
      (options.auth?.principalId !== "example" ||
        options.auth.attributes.verified !== "current" ||
        options.idempotencyKey !== target.thread)
    ) {
      throw Error("Expected the current creator and occurrence key");
    }
    return from(target.thread).send(message, { ...options, state: target });
  },
});
