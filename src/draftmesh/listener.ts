// Where the browser comes back to after a sign-in that the app started: a page on this computer, for that one answer.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { renderMessagePage, sendPage } from "../auth/providers/builtin-pages";

export interface Listener {
  address: string;
  close(): void;
  closeAfter(ms: number): void;
}

export async function listen(finish: (answer: URLSearchParams) => Promise<{ ok: boolean; title: string; message: string }>): Promise<Listener> {
  let host = "";
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://listener.invalid");
    // Another name for this computer is how a web page would get here.
    if (req.headers.host !== host || req.method !== "GET" || url.pathname !== "/callback") {
      res.writeHead(404, { connection: "close" }).end();
      return;
    }
    void finish(url.searchParams).then(({ ok, ...page }) => {
      res.setHeader("connection", "close");
      sendPage(req, res, ok ? 200 : 400, renderMessagePage(page));
    }, () => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  let timer: NodeJS.Timeout | undefined;
  const close = (): void => {
    clearTimeout(timer);
    server.close();
  };
  return {
    address: `http://${host}/callback`, close,
    closeAfter(ms) {
      clearTimeout(timer);
      timer = setTimeout(close, ms);
      timer.unref();
    },
  };
}
