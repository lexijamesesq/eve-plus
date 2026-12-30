import assert from "node:assert/strict";
import { defineEval } from "eve/evals";

export default defineEval({
  async test(t) {
    const { sessionIds } = await t.target.dispatchSchedule("clock");
    assert.equal(sessionIds.length, 1);
    const turn = await t.target.attach(sessionIds[0]).nextTurn();
    turn.succeeded();
    assert.equal(turn.reply, "Checking now.");
    assert.deepEqual((await t.target.dispatchSchedule("clock")).sessionIds, []);
  },
});
