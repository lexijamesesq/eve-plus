import { defineSchedule, schedules } from "eve/schedules";
import { timers } from "../lib/reminders";
import reminders from "./reminders";

export default defineSchedule({
  cron: "* * * * *",
  async run({ to }) {
    await timers.tick(await schedules(reminders), to);
  },
});
