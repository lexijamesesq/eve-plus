import { defineDynamicSchedules, type SchedulePrincipalReference } from "eve/schedules";
import { z } from "zod";
import inbox from "../channels/inbox";
import { owner, timers } from "../lib/reminders";

function isOwner(principal: SchedulePrincipalReference) {
  return (
    principal.principalId === owner.principalId &&
    principal.authenticator === owner.authenticator &&
    principal.type === owner.principalType &&
    principal.issuer === undefined &&
    principal.subject === undefined
  );
}

export default defineDynamicSchedules({
  provider: timers.provider,
  inputSchema: z.strictObject({ note: z.string() }),
  scope({ session, operation }) {
    const who = session.auth.current;
    if (!who && session.schedule?.definition === "clock" && operation === "list") return "personal";
    return who && isOwner({ ...who, type: who.principalType }) ? "personal" : null;
  },
  approval: { create: () => "not-applicable" },
  async auth({ principal, schedule }) {
    if (isOwner(principal)) return { ...owner, attributes: { verified: "current" } };
    await schedule.disable();
    return null;
  },
  async run({ to, auth, payload, occurrence }) {
    const target = { thread: occurrence.executionId };
    const idempotencyKey = occurrence.executionId;
    const clock = timers.clockTo();
    if (clock) {
      await clock(inbox, target).send(payload.note, { auth, idempotencyKey });
    } else {
      await to(inbox, target).send(payload.note, { idempotencyKey });
    }
  },
});
