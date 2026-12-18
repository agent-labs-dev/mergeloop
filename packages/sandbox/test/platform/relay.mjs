// The local platform's relay (test only): the one route out of a box's network. It runs in a
// container on the box's internal network, aliased to the hosts the platform intercepts, and on a
// second network that reaches the host. Each request it takes it hands to the host's router as it
// came, naming the address it came from and the host it was sent to. It decides nothing.
import { createServer, request as forward } from "node:http";

const ROUTER = process.env.ROUTER ?? "";
const [host, port] = ROUTER.split(":");

createServer((req, res) => {
  const out = forward(
    {
      host,
      port: Number(port),
      method: req.method,
      path: req.url,
      headers: {
        ...req.headers,
        "x-mergeloop-from": String(req.socket.remoteAddress ?? "").replace(/^::ffff:/, ""),
        "x-mergeloop-host": String(req.headers.host ?? ""),
      },
    },
    (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    },
  );
  out.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(out);
}).listen(80);
