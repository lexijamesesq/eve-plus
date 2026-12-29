import { once } from "node:events";
import { createServer } from "node:http";
import { defineEvalConfig } from "eve/evals";

// Only the remote Sessions endpoint is synthetic. Let eve run the installed slot.
export default defineEvalConfig({
  async setup() {
    const received = Promise.withResolvers<void>();
    const writes: {
      path: string;
      session: { document: boolean; thoughts: boolean };
      messages: { role: string; content: string }[];
    }[] = [];
    const server = createServer(async (request, response) => {
      if (request.method !== "POST") return response.writeHead(405).end();
      let body = "";
      for await (const chunk of request) body += chunk;
      const { session, messages } = JSON.parse(body);
      writes.push({ path: request.url ?? "", session, messages });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ thoughts: [], checking: false }));
      if (writes.length === 2) received.resolve();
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
