import { defineSchedule } from "eve/schedules";
import inbox from "../channels/inbox";
import { owner } from "../lib/reminders";

export default defineSchedule({
  cron: "0 0 1 1 *",
  async run({ to }) {
    await to(inbox, { thread: "request" }).send("Remind me to check the proof in a minute.", {
      auth: owner,
    });
  },
});
