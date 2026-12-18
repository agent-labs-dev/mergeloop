// A fake mailbox for the image tests, run in a container at `job.mergeloop.internal`: it serves
// `SPEC` (JSON) at `GET /jobs/self/spec`, takes any `POST /jobs/self/...`, and logs each request,
// with its body, as one JSON line on stdout. With `SPEC_HELD`, it never answers the spec.
import { createServer } from "node:http";

createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    // The test's own check that the mailbox is up: answered, not logged.
    if (req.url === "/up") return void res.writeHead(204).end();
    process.stdout.write(`${JSON.stringify({ method: req.method, url: req.url, body })}\n`);
    if (req.method === "GET" && req.url === "/jobs/self/spec") {
      if (process.env.SPEC_HELD === "1") return;
      res.writeHead(200, { "content-type": "application/json" }).end(process.env.SPEC ?? "{}");
    } else if (req.method === "POST" && req.url?.startsWith("/jobs/self/")) {
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    } else {
      res.writeHead(404).end();
    }
  });
}).listen(80);
