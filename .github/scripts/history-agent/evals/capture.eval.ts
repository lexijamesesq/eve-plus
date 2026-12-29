import assert from "node:assert/strict";
import { defineEval } from "eve/evals";
import type config from "./evals.config";

export default defineEval<typeof config>({
  timeoutMs: 30000,
  async test(t) {
    const turn = await t.send("Release the sample.");
    turn.succeeded();
    const next = await turn.session.send("Withdraw the release.");
    next.succeeded();
    // Settlement can reach the client before the capture request.
    await t.context.appended;
    const { writes } = t.context;
    assert.equal(writes.length, 2);
    assert.equal(writes[0].path, writes[1].path);
    assert.ok(writes[0].path.includes(turn.session.id));
    for (const [i, text] of ["Release the sample.", "Withdraw the release."].entries()) {
      const { messages, session } = writes[i];
      assert.equal(session.document, false);
      assert.equal(session.thoughts, false);
      assert.deepEqual(
        messages.map((m) => m.role),
        ["user", "assistant"],
      );
      assert.ok(messages[0].content.endsWith(text));
      assert.ok(messages[1].content.endsWith("Noted."));
    }
  },
});
