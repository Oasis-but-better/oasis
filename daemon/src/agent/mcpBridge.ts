// The stdio side of the lead's MCP server (daemon/agent-loop.md, "Vendor lead"). A vendor CLI starts this as its
// `oasis` MCP server: `node mcpBridge.js <socket> <key>`. It connects to the daemon's socket, sends the key on the
// first line, then copies lines both ways. Every MCP message is handled inside the daemon (mcp.ts), so this file
// stays dependency-free and runs as plain Node (type stripping in dev, compiled in dist).

import { connect } from "node:net";

const [socket, key] = process.argv.slice(2);
if (!socket || !key) {
  process.stderr.write("usage: mcpBridge <socket> <key>\n");
  process.exit(2);
}

const conn = connect(socket);
conn.on("connect", () => {
  conn.write(`${JSON.stringify({ oasis_key: key })}\n`);
  process.stdin.pipe(conn);
});
conn.pipe(process.stdout);
conn.on("error", (e) => {
  process.stderr.write(`oasis mcp bridge: ${e.message}\n`);
  process.exit(1);
});
conn.on("close", () => process.exit(0));
process.stdin.on("end", () => conn.end());
