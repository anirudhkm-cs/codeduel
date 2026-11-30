import type { RequestListener, Server } from "node:http";

/** Socket.IO's default path. */
const SOCKET_PATH = "/socket.io/";

/**
 * Serve every request with the app except Socket.IO's own, which it already answers.
 * Socket.IO only hides its requests from listeners added before it, and the app is added after.
 */
export function attachApp(server: Server, app: RequestListener): void {
  server.on("request", (req, res) => {
    if (!req.url?.startsWith(SOCKET_PATH)) app(req, res);
  });
}
