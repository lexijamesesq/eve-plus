import assert from "node:assert/strict";
import { defineEval } from "eve/evals";
import type config from "./evals.config";

export default defineEval<typeof config>({
  timeoutMs: 30000,
  async test(t) {
    const turn = await t.send("The release was withdrawn. Check earlier work.");
    turn.succeeded();
    turn.calledTool("history__browse");
    assert.equal(turn.reply, "Earlier advice superseded. Holding.");
    await t.context.appended;
    const [start, end] = t.context.writes;
    assert.equal(start.path, end.path);
    assert.equal(start.session.thoughts, true);
    assert.equal(start.acked_thought, undefined);
    assert.equal(end.acked_thought, 1);
    assert.deepEqual(
      t.context.writes.flatMap((b) => b.messages.map((m) => m.role)),
      ["user", "assistant"],
    );
    assert.doesNotMatch(JSON.stringify(t.context.writes), /Release the sample|history__browse/);
  },
});
