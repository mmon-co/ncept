import { isContentDigest, isPatchId, type ExactPatchRef } from "@mmon-co/ncept-core";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export async function hubRequest(
  request: Request,
  capture: (ref: ExactPatchRef, bundle: unknown) => object | Promise<object>,
) {
  const server = new Server({ name: "test Hub", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (params.name === "capture") {
      const bundle = params.arguments?.bundle;
      const ref = bundle && typeof bundle === "object" && "terminal" in bundle ? bundle.terminal : undefined;
      if (
        !ref ||
        typeof ref !== "object" ||
        !("identity" in ref) ||
        !("digest" in ref) ||
        !isPatchId(ref.identity) ||
        !isContentDigest(ref.digest)
      )
        throw new Error("Missing capture terminal");
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(await capture({ identity: ref.identity, digest: ref.digest }, bundle)),
          },
        ],
      };
    }
    if (params.name !== "name" && params.name !== "publish") throw new Error("Unexpected Hub tool");
    return { content: [{ type: "text" as const, text: "{}" }] };
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
