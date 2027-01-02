// The pictures of the documentation, as SVG. Every text in them is also in the Markdown beside them, so what does not fit is cut.
// The pages turn them into PNG, which more places that show Markdown can display.

export interface Picture {
  width: number;
  height: number;
  svg: string;
}

const INK = "#080808";
const SOFT = "#5c5c5c";
const ACCENT = "#ff6000";
const FONT = "font-family=\"'Helvetica Neue', Helvetica, Arial, 'Liberation Sans', sans-serif\"";

const xml = (text: string): string =>
  text.replace(/[\u0000-\u001f\u007f\ufffe\uffff]/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Cuts by a guess at the width: nothing measures text here. */
function cut(text: string, width: number, size: number): string {
  const most = Math.max(4, Math.floor(width / (size * 0.53)));
  const letters = Array.from(text);
  return letters.length <= most ? text : `${letters.slice(0, most - 1).join("")}…`;
}

const write = (x: number, y: number, text: string, { size = 13, color = SOFT, bold = false, middle = false } = {}): string =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${color}"${bold ? ' font-weight="700"' : ""}${middle ? ' text-anchor="middle"' : ""}>${xml(text)}</text>`;

interface Box { x: number; y: number; w: number; h: number; title: string; lines?: string[]; strong?: boolean; dashed?: boolean }

function box({ x, y, w, h, title, lines = [], strong, dashed }: Box): string {
  return [
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="${strong ? "#fff3eb" : "#ffffff"}" stroke="${strong ? ACCENT : INK}" stroke-width="1.5"${dashed ? ' stroke-dasharray="6 4"' : ""}/>`,
    write(x + 14, y + 25, cut(title, w - 28, 15), { size: 15, color: INK, bold: true }),
    ...lines.map((line, i) => write(x + 14, y + 46 + i * 18, cut(line, w - 28, 13))),
  ].join("");
}

/** Through these points, with a head at the end. `label` sits above the first stretch. */
function arrow(points: [number, number][], label = ""): string {
  const [[x1, y1], [x2]] = points as [[number, number], [number, number]];
  return `<polyline points="${points.map((p) => p.join(",")).join(" ")}" fill="none" stroke="${INK}" stroke-width="1.5" marker-end="url(#head)"/>`
    + (label ? write((x1 + x2) / 2, y1 - 8, label, { size: 12, middle: true }) : "");
}

const picture = (width: number, height: number, title: string, body: string[]): Picture => ({
  width, height,
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" ${FONT}><title>${xml(title)}</title>`
    + `<defs><marker id="head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0 10 5 0 10Z" fill="${INK}"/></marker></defs>`
    + `<rect width="${width}" height="${height}" fill="#ffffff"/>${body.join("")}</svg>`,
});

export interface Group {
  title: string;
  servers: { title: string; line: string }[];
}

/** Who manages what, and where it is. */
export function drawOverview(deployer: string, groups: Group[]): Picture {
  const [left, row, gap] = [400, 62, 24];
  const width = 1040;
  const heights = groups.map(({ servers }) => 46 + servers.length * row + 6);
  const height = Math.max(290, 60 + heights.reduce((sum, h) => sum + h + gap, -gap));
  const middle = 165;
  let y = 30;
  const drawn = groups.map(({ title, servers }, i) => {
    const top = y;
    y += heights[i]! + gap;
    const at = top + 24;
    return [
      box({ x: left, y: top, w: width - left - 30, h: heights[i]!, title, dashed: true }),
      ...servers.map((server, n) => box({ x: left + 16, y: top + 42 + n * row, w: width - left - 62, h: row - 8, title: server.title, lines: [server.line] })),
      arrow([[270, middle + 35], [335, middle + 35], [335, at], [left, at]]),
    ].join("");
  });
  return picture(width, height, "All deployments", [
    box({ x: 30, y: 30, w: 240, h: 60, title: "Administrators", lines: ["Set up, change and update"] }),
    arrow([[150, 90], [150, middle]]),
    box({ x: 30, y: middle, w: 240, h: 72, title: "GordoLabs Deployer", lines: [deployer], strong: true }),
    ...drawn,
  ]);
}

export interface ServerPicture {
  domain: string;
  /** Visitors come through Cloudflare. */
  proxied: boolean;
  /** Such as "Ports 80 and 443: everyone". */
  firewall: string[];
  place: string;
  address: string;
  product: string;
  service: string;
  /** Where the data is, and on what. */
  data: string[];
  source: string[];
  sshPort: number;
  signIn: string | null;
  mail: string | null;
  /** Data that is not on the server. */
  elsewhere: string[];
}

/** One server: how visitors reach it, what runs there, and where the data is. */
export function drawServer(s: ServerPicture): Picture {
  const outside = s.signIn !== null || s.mail !== null || s.elsewhere.length > 0;
  const left = 280;
  const inner = s.proxied ? left + 290 : left + 110;
  const right = inner + 440;
  const width = right + (outside ? 380 : 30);
  return picture(width, 460, s.domain, [
    box({ x: 30, y: 105, w: 250, h: 66, title: "Visitors", lines: [s.domain] }),
    ...(s.proxied ? [box({ x: left + 70, y: 105, w: 150, h: 66, title: "Cloudflare", lines: ["Proxy"] }), arrow([[left, 138], [left + 70, 138]], "443")] : []),
    box({ x: inner, y: 30, w: 440, h: 400, title: `Server ${s.address}`, lines: [s.place], strong: true }),
    box({ x: inner + 20, y: 105, w: 170, h: 66, title: "Caddy", lines: ["Certificate, https"] }),
    box({ x: inner + 240, y: 105, w: 180, h: 66, title: s.product, lines: [`Service ${s.service}`] }),
    box({ x: inner + 20, y: 225, w: 400, h: 84, title: "Data", lines: s.data }),
    box({ x: inner + 20, y: 330, w: 400, h: 84, title: "Firewall", lines: s.firewall, dashed: true }),
    arrow([[s.proxied ? left + 220 : left, 138], [inner + 20, 138]], "443"),
    arrow([[inner + 190, 138], [inner + 240, 138]]),
    arrow([[inner + 105, 171], [inner + 105, 225]]),
    arrow([[inner + 330, 171], [inner + 330, 225]]),
    box({ x: 30, y: 225, w: 250, h: 66, title: "Deployer", lines: [`Remote access, port ${s.sshPort}`] }),
    arrow([[left, 258], [inner, 258]]),
    box({ x: 30, y: 345, w: 250, h: 84, title: "Source", lines: s.source }),
    arrow([[left, 387], [inner, 387]]),
    ...(s.signIn !== null ? [box({ x: right + 80, y: 105, w: 270, h: 66, title: "Sign-in", lines: [s.signIn] }), arrow([[inner + 420, 130], [right + 80, 130]])] : []),
    ...(s.mail !== null ? [box({ x: right + 80, y: 225, w: 270, h: 66, title: "Email", lines: [s.mail] }), arrow([[inner + 420, 155], [right + 40, 155], [right + 40, 258], [right + 80, 258]])] : []),
    ...(s.elsewhere.length > 0 ? [box({ x: right + 80, y: 345, w: 270, h: 84, title: "Data elsewhere", lines: s.elsewhere }), arrow([[inner + 420, 163], [right + 20, 163], [right + 20, 387], [right + 80, 387]])] : []),
  ]);
}
