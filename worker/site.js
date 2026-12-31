// worker/site.js — v17: the shared design system and the page shell for the price board's
// multi-page research site. Every HTML page (including the landing page at /) is server-rendered
// inside this shell: colours, type scale, cards, pills, tables, the sticky top nav with the active
// page marked, breadcrumbs and the footer. No external asset: no font, no stylesheet, no script.

export const SITE_NAME = 'inference price board';
export const SITE_TAGLINE = 'What AI inference costs, on every venue.';
export const SITE_ORIGIN_DEFAULT = 'https://app-runway.automato.workers.dev';

/** The nav: the site's pages, in reading order. `key` matches the page's own id. */
export const NAV = [
  { key: 'home', href: '/', label: 'Overview' },
  { key: 'prices', href: '/prices', label: 'Prices' },
  { key: 'venues', href: '/venues', label: 'Venues' },
  { key: 'leaderboard', href: '/leaderboard', label: 'Leaderboard' },
  { key: 'spread', href: '/spread', label: 'Spread' },
  { key: 'index', href: '/index', label: 'Index' },
  { key: 'cost', href: '/cost', label: 'Cost' },
  { key: 'diem', href: '/diem', label: 'DIEM' },
  { key: 'changes', href: '/changes', label: 'Changes' },
  { key: 'stats', href: '/stats', label: 'Stats' },
  { key: 'calculator', href: '/calculator', label: 'Calculator' },
  { key: 'charts', href: '/charts', label: 'Charts' },
  { key: 'api', href: '/api-docs', label: 'API' },
  { key: 'about', href: '/about', label: 'About' },
];

/** Extra nav targets that live off the main row (kept reachable from the footer and the API page). */
export const NAV_MORE = [
  { href: '/mcp', label: 'MCP for agents' },
  { href: '/cards', label: 'Stat cards' },
  { href: '/feed.xml', label: 'Atom feed' },
  { href: '/llms.txt', label: 'llms.txt' },
  { href: '/sitemap.xml', label: 'Sitemap' },
];

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The one stylesheet. Dark by default, with a `prefers-color-scheme: light` override so the
 *  whole site follows the reader's system setting without a toggle script. 390px-first: nothing
 *  may scroll sideways except a table inside its own `.scroll` box. */
export const SITE_CSS = `
:root{
  --bg:#0b0f15; --bg2:#0f1520; --panel:#111a27; --panel2:#16202e; --line:#1e2c3f; --line2:#2a3b52;
  --txt:#e9eff7; --dim:#8fa2b8; --dim2:#5f7288;
  --accent:#7ee787; --accent2:#79c0ff; --warn:#f0b86e; --bad:#ff7b72;
  --v:#c9a3ff; --o:#79c0ff; --a:#7ee787; --s:#f0b86e;
  --r:14px; --r-sm:9px; --w:1080px;
  --sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
}
@media (prefers-color-scheme: light){
  :root{
    --bg:#f6f8fb; --bg2:#eef2f8; --panel:#ffffff; --panel2:#f1f5fa; --line:#d7e0ec; --line2:#b9c7da;
    --txt:#12202f; --dim:#54657a; --dim2:#7a8ba0;
    --accent:#1a7f37; --accent2:#0a66c2; --warn:#9a6700; --bad:#b3261e;
    --v:#7c3aed; --o:#0a66c2; --a:#1a7f37; --s:#9a6700;
  }
}
*{box-sizing:border-box}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
html,body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.5 var(--sans)}
body{min-height:100vh;display:flex;flex-direction:column}
a{color:var(--accent2);text-decoration:none}
a:hover{text-decoration:underline}
.wrap{width:100%;max-width:var(--w);margin:0 auto;padding:0 14px}
.wrap-narrow{width:100%;max-width:820px;margin:0 auto;padding:0 14px}

/* sticky top nav */
.navbar{position:sticky;top:0;z-index:30;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:saturate(140%) blur(8px);border-bottom:1px solid var(--line)}
.navbar-in{display:flex;align-items:center;gap:10px;max-width:var(--w);margin:0 auto;padding:8px 14px;flex-wrap:wrap}
.brand{display:inline-flex;align-items:center;gap:8px;font-size:11.5px;letter-spacing:.12em;text-transform:uppercase;font-weight:700;color:var(--txt);white-space:nowrap}
.brand i{width:9px;height:9px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 4px color-mix(in srgb,var(--accent) 20%,transparent);display:inline-block}
.navlinks{display:flex;gap:2px;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch;max-width:100%;margin-left:auto}
.navlinks::-webkit-scrollbar{display:none}
.navlinks a{color:var(--dim);font-size:13px;padding:5px 9px;border-radius:999px;white-space:nowrap}
.navlinks a:hover{color:var(--txt);background:var(--panel2);text-decoration:none}
.navlinks a[aria-current="page"]{color:var(--txt);background:var(--panel2);border:1px solid var(--line2);font-weight:600}
.searchbox{margin-left:auto;display:flex;align-items:center;gap:6px;min-width:0}
.searchbox input{width:150px;max-width:46vw;background:var(--panel2);border:1px solid var(--line);color:var(--txt);border-radius:999px;padding:6px 11px;font-size:13px}
.searchbox input:focus{outline:1px solid var(--accent2);border-color:var(--accent2)}
@media(min-width:860px){.searchbox input{width:210px}}
.searchbox button{background:var(--panel2);border:1px solid var(--line);color:var(--dim);border-radius:999px;padding:6px 10px;font-size:12.5px;cursor:pointer}
.searchbox button:hover{color:var(--txt);border-color:var(--line2)}

/* breadcrumbs */
.crumbs{font-size:12px;color:var(--dim2);padding:10px 0 0;display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.crumbs a{color:var(--dim)}
.crumbs span.sep{opacity:.5}
.crumbs .cur{color:var(--txt)}

/* type */
h1{font-size:clamp(26px,6.4vw,40px);line-height:1.06;letter-spacing:-.025em;margin:12px 0 8px;font-weight:760}
h1 em{font-style:normal;background:linear-gradient(100deg,var(--accent),var(--accent2) 60%,var(--v));-webkit-background-clip:text;background-clip:text;color:transparent}
h2{font-size:19px;letter-spacing:-.01em;margin:26px 0 8px}
h3{font-size:12.5px;margin:16px 0 6px;color:var(--dim);text-transform:uppercase;letter-spacing:.07em;font-weight:700}
p{margin:7px 0}
.sub{color:var(--dim);font-size:14.5px;max-width:72ch;margin:0}
.muted{color:var(--dim)}
.tiny{font-size:12.5px}
.mono{font-family:var(--mono);font-size:12.5px}
.nowrap{white-space:nowrap}

/* page head + cards + panels */
.pagehead{padding:4px 0 2px}
.cards{display:grid;grid-template-columns:1fr;gap:12px;margin:16px 0 0}
@media(min-width:600px){.cards{grid-template-columns:repeat(2,1fr)}}
@media(min-width:960px){.cards.tiles-4{grid-template-columns:repeat(4,1fr)}.cards.tiles-3{grid-template-columns:repeat(3,1fr)}}
.card{position:relative;background:linear-gradient(180deg,var(--panel),var(--bg2));border:1px solid var(--line);border-radius:var(--r);padding:14px 14px 12px;overflow:hidden}
.card::before{content:"";position:absolute;left:0;right:0;top:0;height:3px;background:linear-gradient(90deg,var(--accent2),var(--v));opacity:.8}
.card .k{font-size:10.5px;color:var(--dim);text-transform:uppercase;letter-spacing:.09em;font-weight:700}
.card .v{font-size:27px;font-weight:740;letter-spacing:-.02em;line-height:1.1;margin:7px 0 5px;font-variant-numeric:tabular-nums}
.card .v.small{font-size:19px}
.card .n{font-size:12.5px;color:var(--dim);line-height:1.45}
.card .n b{color:var(--txt);font-weight:600}
.panel{background:linear-gradient(180deg,var(--panel),var(--bg2));border:1px solid var(--line);border-radius:var(--r);padding:14px;margin-top:12px}
.panel h3:first-child,.panel h2:first-child{margin-top:0}
.panel.flush{padding:0}
.empty{color:var(--dim);font-size:13px;margin:6px 0}

/* pills + badges */
.pill{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11.5px;border:1px solid var(--line);background:var(--panel2);color:var(--dim);white-space:nowrap}
.pill.v{color:var(--v);border-color:color-mix(in srgb,var(--v) 45%,var(--line))}
.pill.o{color:var(--o);border-color:color-mix(in srgb,var(--o) 45%,var(--line))}
.pill.a{color:var(--a);border-color:color-mix(in srgb,var(--a) 45%,var(--line))}
.pill.s{color:var(--s);border-color:color-mix(in srgb,var(--s) 45%,var(--line))}
.pill.warn{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 50%,var(--line))}
.pill.bad{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 50%,var(--line))}
.pill.ok,.pill.win{color:var(--accent);border-color:color-mix(in srgb,var(--accent) 45%,var(--line))}
.tag{font-size:11px;color:var(--dim2);letter-spacing:.04em;text-transform:uppercase}

/* tables: the ONLY thing that may scroll sideways, inside its own box */
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{padding:7px 6px;text-align:right;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums;white-space:nowrap}
th{color:var(--dim);font-weight:600;font-size:11.5px;text-transform:uppercase;letter-spacing:.04em}
th.left,td.left{text-align:left}
td.wrap-ok,th.wrap-ok{white-space:normal}
tbody tr:hover{background:color-mix(in srgb,var(--panel2) 60%,transparent)}
td .pill{margin-left:2px}

/* controls */
.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:10px 0 6px}
.controls input[type=search],.controls select,.controls input[type=text]{background:var(--panel2);border:1px solid var(--line);color:var(--txt);border-radius:var(--r-sm);padding:8px 10px;font-size:14px;min-width:0}
.controls input[type=search]{flex:1 1 220px}
.controls select{flex:0 1 auto}
.controls input:focus,.controls select:focus{outline:1px solid var(--accent2);border-color:var(--accent2)}
.controls .lbl{font-size:12px;color:var(--dim)}
button.mini{background:var(--panel2);border:1px solid var(--line);color:var(--dim);border-radius:6px;padding:3px 8px;font-size:12px;cursor:pointer}
button.mini:hover{border-color:var(--bad);color:var(--bad)}
th[data-sort]{cursor:pointer;user-select:none}
th[data-sort]:hover{color:var(--txt)}
th .arrow{font-size:10px;opacity:.55;margin-left:3px}
th.sorted .arrow{opacity:1;color:var(--accent2)}

/* tiles (the compact stat boxes used by /stats, /changes, /calculator, /diem) */
.tiles{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-top:4px}
@media(min-width:640px){.tiles{grid-template-columns:repeat(4,1fr)}}
.tiles.cols-3{grid-template-columns:repeat(2,1fr)}
@media(min-width:640px){.tiles.cols-3{grid-template-columns:repeat(3,1fr)}}
.tile{background:var(--panel2);border:1px solid var(--line);border-radius:var(--r-sm);padding:9px 10px}
.tile .k{font-size:10.5px;color:var(--dim);text-transform:uppercase;letter-spacing:.05em}
.tile .v{font-size:19px;font-weight:700;font-variant-numeric:tabular-nums;margin-top:2px}
.tile .n{font-size:11px;color:var(--dim);margin-top:2px}

/* charts + embeds */
.chartwrap{margin-top:8px;overflow-x:auto;max-width:100%}
.chartwrap svg{display:block;width:100%;max-width:100%;height:auto}
svg.chart{display:block;width:100%;min-width:300px;height:auto}
.legend{display:flex;gap:12px;flex-wrap:wrap;font-size:12px;color:var(--dim);margin-top:4px}
.legend i{display:inline-block;width:10px;height:3px;border-radius:2px;margin-right:5px;vertical-align:middle}
.spark{height:34px;margin-top:6px}
.spark svg{display:block;width:100%;height:34px}
.badgerow{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:6px}
.badgerow img{display:block;height:20px;width:auto}
.embed{background:var(--panel2);border:1px solid var(--line);border-radius:var(--r);padding:12px 14px;margin-top:12px}
.embed img{display:block;max-width:100%;height:auto}
.embed h3{margin:0 0 2px;color:var(--txt);text-transform:none;letter-spacing:0;font-size:15px}
pre{background:var(--bg2);border:1px solid var(--line);border-radius:var(--r-sm);padding:10px 11px;overflow-x:auto;font-family:var(--mono);font-size:12px;color:var(--txt);margin:6px 0 10px}
code{font-family:var(--mono);font-size:12.5px;background:var(--panel2);padding:1px 5px;border-radius:5px}
kbd{font-family:var(--mono);font-size:11.5px;border:1px solid var(--line2);border-radius:5px;padding:1px 5px}

/* lists */
ul{margin:6px 0 0;padding-left:20px}
li{margin:4px 0}
ul.plain{list-style:none;padding:0;margin:6px 0 0}
ul.plain li{display:flex;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid var(--line)}
ul.plain li:last-child{border-bottom:0}
ul.plain li .r{text-align:right;font-variant-numeric:tabular-nums}
.gaps{list-style:none;padding:0;margin:0}
.gaps li{padding:9px 0;border-bottom:1px solid var(--line)}
.gaps li:last-child{border-bottom:0}
.gaps .rowhead{display:flex;justify-content:space-between;gap:10px;align-items:baseline}
.gaps .gapnum{font-variant-numeric:tabular-nums;font-weight:700}
.gapbar{display:block;height:7px;border-radius:999px;background:var(--panel2);overflow:hidden;margin-top:5px}
.gapbar i{display:block;height:100%;border-radius:999px;background:linear-gradient(90deg,var(--accent2),var(--v))}

/* grid helpers */
.grid2{display:grid;grid-template-columns:1fr;gap:12px;margin-top:10px}
@media(min-width:860px){.grid2{grid-template-columns:repeat(2,1fr)}}
.grid2 .panel{margin-top:0}
.gallery{display:grid;grid-template-columns:1fr;gap:12px;margin-top:10px}
@media(min-width:820px){.gallery{grid-template-columns:1fr 1fr}}
.gallery figure{margin:0;background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:8px}
.gallery img{display:block;width:100%;height:auto;border-radius:var(--r-sm);border:1px solid var(--line)}
.gallery figcaption{font-size:12.5px;color:var(--dim);padding:8px 4px 2px}
.gallery figcaption b{color:var(--txt)}

/* banners + notes */
.delta{margin:10px 0 2px;padding:9px 11px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--panel2);font-size:13.5px}
.banner{margin:10px 0 2px;padding:10px 12px;border-radius:var(--r-sm);border:1px solid color-mix(in srgb,var(--warn) 55%,var(--line));background:color-mix(in srgb,var(--warn) 12%,var(--panel2));font-size:13px}
.banner.bad{border-color:color-mix(in srgb,var(--bad) 55%,var(--line));background:color-mix(in srgb,var(--bad) 12%,var(--panel2))}
.stamp{font-size:12.5px;color:var(--dim);background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:10px 12px;margin:14px 0 0;line-height:1.6}
.stamp b{color:var(--txt);font-weight:650}

/* link cards on the landing page */
.linkgrid{display:grid;grid-template-columns:1fr;gap:10px;margin-top:10px}
@media(min-width:640px){.linkgrid{grid-template-columns:repeat(2,1fr)}}
.linkcard{display:block;background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:13px 14px;color:var(--txt)}
.linkcard:hover{border-color:var(--line2);text-decoration:none}
.linkcard b{display:block;font-size:15px;margin-bottom:2px}
.linkcard span{display:block;color:var(--dim);font-size:12.5px;line-height:1.45}

/* day selector (/changes), low-coverage banner, badge box, calculator extras */
.daybar{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 4px}
.daybar a,.daybar .cur{font-size:12.5px;padding:3px 9px;border-radius:999px;border:1px solid var(--line);background:var(--panel2);color:var(--dim)}
.daybar a:hover{color:var(--txt);text-decoration:none}
.daybar .cur{color:var(--txt);border-color:var(--line2);font-weight:600}
.lowcov{border-color:color-mix(in srgb,var(--bad) 55%,var(--line));background:color-mix(in srgb,var(--bad) 12%,var(--panel2))}
.badgebox{background:var(--panel2);border:1px solid var(--line);border-radius:var(--r-sm);padding:10px}
.badgebox pre{background:var(--bg2)}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.row3{display:grid;grid-template-columns:2fr 1fr 1fr;gap:10px}
@media(max-width:560px){.row3{grid-template-columns:1fr}}
.presets{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.presets button{background:var(--panel2);border:1px solid var(--line);color:var(--txt);border-radius:999px;padding:5px 11px;font-size:12.5px;cursor:pointer;text-align:left}
.presets button:hover{border-color:var(--accent2)}
.presets button small{display:block;color:var(--dim);font-size:11px}
.bar{display:inline-block;height:7px;border-radius:4px;background:var(--accent2);vertical-align:middle;max-width:120px}
.bar.win{background:var(--accent)}.bar.spot{background:var(--warn)}
.share{margin-top:10px;font-size:12.5px;word-break:break-all}
.err{color:var(--warn)}
label{display:block;font-size:11.5px;color:var(--dim);margin:8px 0 3px;text-transform:uppercase;letter-spacing:.04em}
input,select{font:inherit}
.panel input,.panel select{width:100%;background:var(--panel2);border:1px solid var(--line);color:var(--txt);border-radius:var(--r-sm);padding:9px 10px;font-size:15px;font-variant-numeric:tabular-nums}
.panel input:focus,.panel select:focus{outline:1px solid var(--accent2);border-color:var(--accent2)}
.sparkline{display:block}
.note{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:12px 14px;font-size:13px;color:var(--dim);margin-top:14px}
.nav{color:var(--dim)}
footer:not(.site){margin-top:24px;font-size:12px;color:var(--dim);border-top:1px solid var(--line);padding-top:12px}

/* footer */
footer.site{margin-top:auto;padding:22px 0 26px;border-top:1px solid var(--line);background:var(--bg2)}
footer.site .wrap{display:flex;flex-direction:column;gap:8px}
footer.site p{margin:0;font-size:12px;color:var(--dim)}
footer.site .footlinks{display:flex;flex-wrap:wrap;gap:12px;font-size:12.5px}
footer.site .footlinks a{color:var(--dim)}
footer.site .footlinks a:hover{color:var(--txt)}
`;

/** The nav's own CSS, for the pages that keep their own stylesheet (the calculator is an app,
 *  not a document, and brings its own tokens). Same class names, same sticky bar. */
export const NAV_CSS = `
.navbar{position:sticky;top:0;z-index:30;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:saturate(140%) blur(8px);border-bottom:1px solid var(--line);margin:-14px -12px 14px}
.navbar-in{display:flex;align-items:center;gap:10px;max-width:1080px;margin:0 auto;padding:8px 14px;flex-wrap:wrap}
.navbar .brand{display:inline-flex;align-items:center;gap:8px;font-size:11.5px;letter-spacing:.12em;text-transform:uppercase;font-weight:700;color:var(--txt);white-space:nowrap;text-decoration:none}
.navbar .brand i{width:9px;height:9px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 4px color-mix(in srgb,var(--accent) 20%,transparent);display:inline-block}
.navbar .navlinks{display:flex;gap:2px;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch;max-width:100%;margin-left:auto}
.navbar .navlinks::-webkit-scrollbar{display:none}
.navbar .navlinks a{color:var(--dim);font-size:13px;padding:5px 9px;border-radius:999px;white-space:nowrap;text-decoration:none}
.navbar .navlinks a:hover{color:var(--txt);background:var(--panel2)}
.navbar .navlinks a[aria-current="page"]{color:var(--txt);background:var(--panel2);border:1px solid var(--line);font-weight:600}
`;

/** One nav link. */
function navLink(item, active) {
  return `<a href="${esc(item.href)}"${item.key === active ? ' aria-current="page"' : ''}>${esc(item.label)}</a>`;
}

/** The sticky top nav + the search box that jumps to /model/<slug>. `active` is one of NAV keys. */
export function siteNav({ active = '', search = true } = {}) {
  const links = NAV.map((n) => navLink(n, active)).join('');
  const box = search
    ? `<form class="searchbox" role="search" action="/prices" method="get" id="sitesearch"><input type="search" name="q" id="siteq" placeholder="Find a model…" aria-label="Find a model" autocomplete="off" spellcheck="false"><button type="submit">Go</button></form>`
    : '';
  return `<nav class="navbar" aria-label="Site"><div class="navbar-in"><a class="brand" href="/"><i></i>inference price board</a><div class="navlinks">${links}</div>${box}</div></nav>`;
}

/** Breadcrumbs: home > ... trail, last item is the current page (plain text). */
export function crumbs(trail = []) {
  const items = [{ href: '/', label: 'Overview' }, ...trail];
  return `<div class="wrap"><p class="crumbs">${items.map((it, i) => {
    const last = i === items.length - 1;
    const sep = i ? '<span class="sep">/</span>' : '';
    return last ? `${sep}<span class="cur">${esc(it.label)}</span>` : `${sep}<a href="${esc(it.href)}">${esc(it.label)}</a>`;
  }).join(' ')}</p></div>`;
}

/** The footer: sources, the blend, the honest-data note, and the off-nav links. */
export function siteFooter({ fetchedAt = null, extra = '' } = {}) {
  const at = fetchedAt ? String(fetchedAt).replace('T', ' ').slice(0, 16) : null;
  const more = NAV_MORE.map((m) => `<a href="${esc(m.href)}">${esc(m.label)}</a>`).join('');
  return `<footer class="site"><div class="wrap">
<p>${at ? `Data as of ${esc(at)} UTC. ` : ''}Sources: Venice, OpenRouter, AntSeed (antseedstats.com, CC BY 4.0), Surplus Intelligence, DIEM via Base eth_call. Blended price = 0.75 × input + 0.25 × output, USD per 1M tokens.</p>
<p>An AntSeed listing is what a seller advertises, not a sale; a seller's revenue is what buyers settled to it. A Surplus spot ask is a live spot market that varies per offer. DIEM is counts only, never a price. A failed read is "unavailable", never 0. Nothing here is investment advice.</p>
${extra ? `<p>${extra}</p>` : ''}
<div class="footlinks"><a href="/api-docs">API docs</a><a href="/about">About &amp; methods</a>${more}</div>
</div></footer>`;
}

/** The client script for the search box: type a model, jump to its /model/<slug> page. On /prices
 *  the same box filters the table (the page's own script handles it and sets data-live). */
export const SEARCH_SCRIPT = `<script>
(function(){
  var f=document.getElementById('sitesearch'); if(!f) return;
  var i=document.getElementById('siteq');
  if(f.getAttribute('data-live')==='1') return;
  f.addEventListener('submit',function(e){
    var q=(i&&i.value||'').trim(); if(!q) return;
    e.preventDefault();
    window.location.href='/model/'+encodeURIComponent(q.toLowerCase().replace(/\\s+/g,'-'));
  });
})();
</script>`;

/** The whole page: head (title, description, css), nav, breadcrumbs, body, footer. `script` is
 *  appended before </body> (the search jump script always is, unless `noSearchScript`). */
export function pageShell({
  title, description = '', active = '', trail = [], body = '', script = '',
  fetchedAt = null, footerExtra = '', head = '', noSearchScript = false,
} = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
${description ? `<meta name="description" content="${esc(description)}">` : ''}
<meta name="theme-color" content="#0b0f15">
${head}
<style>${SITE_CSS}</style>
</head>
<body>
${siteNav({ active })}
${crumbs(trail)}
${body}
${siteFooter({ fetchedAt, extra: footerExtra })}
${noSearchScript ? '' : SEARCH_SCRIPT}
${script}
</body>
</html>`;
}

/** A tiny client-side search box handler for the /prices table: filters rows as you type.
 *  The box is the nav's own search input, so one box serves both jobs on that page. */
export const PRICES_SCRIPT = `<script>
(function(){
  var q=document.getElementById('siteq'), f=document.getElementById('pfilter');
  var tbl=document.getElementById('ptbl'); if(!tbl) return;
  var rows=Array.prototype.slice.call(tbl.querySelectorAll('tbody tr'));
  var count=document.getElementById('pcount');
  function apply(){
    var term=(q&&q.value||'').toLowerCase().trim(), mode=(f&&f.value)||'all';
    var shown=0;
    rows.forEach(function(tr){
      var hay=(tr.getAttribute('data-search')||'');
      var ok=(!term||hay.indexOf(term)>=0);
      if(ok&&mode!=='all') ok=(tr.getAttribute('data-tags')||'').split(' ').indexOf(mode)>=0;
      tr.style.display=ok?'':'none'; if(ok) shown++;
    });
    if(count) count.textContent=shown+' of '+rows.length+' rows shown';
  }
  if(q){ q.addEventListener('input',apply); }
  if(f){ f.addEventListener('change',apply); }
  if(q) q.setAttribute('name','q');
  apply();
})();
</script>`;
