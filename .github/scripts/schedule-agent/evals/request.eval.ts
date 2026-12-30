import assert from "node:assert/strict";
import { defineEval } from "eve/evals";

export default defineEval({
  async test(t) {
    const { sessionIds } = await t.target.dispatchSchedule("request");
    assert.equal(sessionIds.length, 1);
    const turn = await t.target.attach(sessionIds[0]).nextTurn();
    turn.succeeded();
    turn.calledTool("schedule__reminders__create");
    assert.match(turn.reply ?? "", /proof--/);
  },
});
