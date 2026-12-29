import { once } from "node:events";
import { createServer } from "node:http";
import { defineEvalConfig } from "eve/evals";

// Only the remote Sessions endpoint is synthetic. Let eve run the installed slot.
export default defineEvalConfig({
  async setup() {
    const received = Promise.withResolvers<void>();
    let browsed = false;
    const writes: {
      path: string;
      acked_thought?: number;
      session: { document: boolean; thoughts: boolean };
      messages: { role: string; content: string }[];
    }[] = [];
    const server = createServer(async (request, response) => {
      if (request.method === "GET" && request.url?.includes("/sessions?")) {
        browsed = true;
        response.writeHead(200, { "Content-Type": "application/json" });
        return response.end(JSON.stringify({ items: [], total: 0 }));
      }
      if (request.method !== "POST") return response.writeHead(405).end();
      let body = "";
      for await (const chunk of request) body += chunk;
      const { session, messages, acked_thought, turn_end } = JSON.parse(body);
      if (session) writes.push({ path: request.url ?? "", session, messages, acked_thought });
      const thoughts =
        browsed && !acked_thought ? [{ seq: 1, number: 12, text: "Release the sample." }] : [];
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ thoughts, checking: false }));
      if (turn_end && writes.length === 2) received.resolve();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Expected a TCP address");
    process.env.HINDSIGHT_API_URL = `http://127.0.0.1:${address.port}`;
    process.env.HINDSIGHT_API_KEY = "synthetic";
    return { writes, server, appended: received.promise };
  },
  teardown(context) {
    context?.server.close();
  },
});
