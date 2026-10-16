import { setupServer } from "msw/node";

/** API fakes per test: `server.use(http.get(...))`. Unhandled requests fail the test. */
export const server = setupServer();
