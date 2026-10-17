import { createServer } from "node:http";
import { calculateTotal } from "./pricing.js";

const readJson = async (req) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  return JSON.parse(body || "{}");
};

export const server = createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/api/orders/quote") {
    const { items = [] } = await readJson(req);
    const total = calculateTotal(items);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ total, currency: "INR" }));
    return;
  }
  res.writeHead(404).end();
});

if (process.argv[1] && import.meta.url.endsWith(process.argv[1]))
  server.listen(Number(process.env.PORT ?? 3010));
