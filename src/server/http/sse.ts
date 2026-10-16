import type { FastifyReply, FastifyRequest } from "fastify";

export interface EventStream {
  send(event: string, data: unknown, id?: number): void;
}

/**
 * Opens a Server-Sent Events response: correct headers, a heartbeat comment so proxies and sleeping laptops keep
 * the connection honest, and cleanup (`onClose`) when the browser goes away.
 */
export const openEventStream = (
  request: FastifyRequest,
  reply: FastifyReply,
  heartbeatMs: number,
  onClose: () => void,
): EventStream => {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const heartbeat = setInterval(() => raw.write(": ping\n\n"), heartbeatMs);
  request.raw.on("close", () => {
    clearInterval(heartbeat);
    onClose();
  });
  return {
    send: (event, data, id) => {
      raw.write(`${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
  };
};
