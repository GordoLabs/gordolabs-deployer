// Somebody with a browser and an authenticator app, at a Deployer server.
import { codeAt, stepAt } from "../../src/web/totp";

/** A browser, as far as cookies and forms go. */
export class Person {
  /** What an authenticator app would hold. */
  secret = "";
  recovery: string[] = [];
  readonly jar = new Map<string, string>();
  constructor(private origin: string) {}
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(new URL(path, this.origin), {
      redirect: "manual", ...init,
      headers: { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(init.method === "POST" ? { origin: this.origin } : {}), ...init.headers },
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      if (value) this.jar.set(name!, value);
      else this.jar.delete(name!);
    }
    return response;
  }
  async submit(page: string, fields: Record<string, string>): Promise<Response> {
    const html = await (await this.fetch(page)).text();
    const hidden = Object.fromEntries([...html.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
    return this.fetch(/action="([^"]+)"/.exec(html)![1]!, { method: "POST", body: new URLSearchParams({ ...hidden, ...fields }) });
  }
  async post(path: string, args: unknown[] = [], headers: Record<string, string> = {}): Promise<{ status: number; value: any; open?: string; error?: string }> {
    const response = await this.fetch(`/api/${path}`, { method: "POST", body: JSON.stringify({ args }), headers: { "content-type": "application/json", ...headers } });
    return { status: response.status, ...await response.json().catch(() => ({})) as { value: unknown } };
  }

  /** The code the app shows, `later` steps from now. */
  code(later = 0): string {
    return codeAt(this.secret, stepAt(Date.now()) + later);
  }
  async setUpAuthenticator(): Promise<Response> {
    const page = await (await this.fetch("/auth/authenticator")).text();
    this.secret = /<code[^>]*>([^<]+)</.exec(page)![1]!.replaceAll(" ", "");
    const response = await this.submit("/auth/authenticator", { code: this.code() });
    this.recovery = (await response.clone().text()).match(/(\w{4}-){3}\w{4}/g) ?? [];
    return response;
  }
}
