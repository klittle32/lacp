// A Letta server that refuses every request with HTTP 401, for the end-to-end
// tests, served on a free port (printed on stdout). Real Letta Code is pointed
// at it with LETTA_BASE_URL, so a made-up credential is refused the way a real
// server refuses an expired or revoked one, and nothing is sent to Letta Cloud.
import http from "node:http"

const server = http.createServer((request, response) => {
  request.resume()
  response.writeHead(401, { "content-type": "application/json" })
  response.end(JSON.stringify({ detail: "refused by the lacp test server" }))
})

server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`${server.address().port}\n`)
})
