/* ============================================================
   AltText Magic — Screencast 时间轴引擎
   ------------------------------------------------------------
   设计约束：
   1) 所有动效必须是「时间的纯函数」——seek(t) 可任意跳转，
      这样逐帧截图导出不会出现抖动或相位漂移。
   2) 不使用 CSS animation / transition 做画面运动（只在
      非关键装饰上用），避免截图时抓到不确定相位。
   3) 光标位置按选择器解析真实布局，改版式无需重算坐标。
   ============================================================ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const seg = (p, a, b) => clamp((p - a) / (b - a));
const easeOut = t => 1 - Math.pow(1 - t, 3);
const easeInOut = t => (t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
const nf = n => n.toLocaleString('en-US');

/* ============================================================
   1. 产品图像（离线矢量，无外部素材依赖）
   ============================================================ */
const PALETTE = [
  { bg1: '#f5efe6', bg2: '#e3d5c2', obj: '#b9a58a', shade: '#9c8767' },
  { bg1: '#eef0ea', bg2: '#dae0d4', obj: '#a9b39c', shade: '#8b9483' },
  { bg1: '#f3ece7', bg2: '#e5d2c6', obj: '#b98a6b', shade: '#9b6f53' },
  { bg1: '#eff1f4', bg2: '#dcdfe5', obj: '#9aa3b0', shade: '#7d8794' },
  { bg1: '#f5f1e8', bg2: '#e8ddc8', obj: '#c0a880', shade: '#a08b68' },
  { bg1: '#f1efef', bg2: '#e0dadc', obj: '#a49aa2', shade: '#887f87' },
];

function art(kind, i = 0) {
  const c = PALETTE[i % PALETTE.length];
  const id = 'g' + kind + i + Math.floor(Math.random() * 1e6);
  const shadow = `<ellipse cx="100" cy="164" rx="52" ry="9" fill="rgba(60,45,30,.13)"/>`;
  let body = '';
  switch (kind) {
    case 'mug':
      body = `${shadow}
      <path d="M62 84h64v52a26 26 0 0 1-26 26H88a26 26 0 0 1-26-26Z" fill="${c.obj}"/>
      <path d="M62 84h64v16H62Z" fill="${c.shade}" opacity=".45"/>
      <path d="M126 96h12a17 17 0 0 1 0 34h-12" fill="none" stroke="${c.obj}" stroke-width="9"/>
      <ellipse cx="94" cy="86" rx="32" ry="6" fill="#fff" opacity=".35"/>`;
      break;
    case 'shirt':
      body = `${shadow}
      <path d="M72 70l28-14 28 14 16 26-14 10-8-12v70H78V94l-8 12-14-10Z" fill="${c.obj}"/>
      <path d="M100 56v100" stroke="${c.shade}" stroke-width="1.5" opacity=".6"/>
      <path d="M78 96h44" stroke="${c.shade}" stroke-width="1.2" opacity=".5"/>
      <circle cx="100" cy="70" r="2.4" fill="${c.shade}"/>
      <circle cx="100" cy="92" r="2.4" fill="${c.shade}"/>`;
      break;
    case 'bag':
      body = `${shadow}
      <path d="M66 92h68l-6 66H72Z" fill="${c.obj}"/>
      <path d="M84 92V78a16 16 0 0 1 32 0v14" fill="none" stroke="${c.shade}" stroke-width="7"/>
      <path d="M66 108h68" stroke="${c.shade}" stroke-width="1.4" opacity=".55"/>`;
      break;
    case 'vase':
      body = `${shadow}
      <path d="M88 62h24l-4 18c14 8 18 22 18 40 0 20-12 34-26 34s-26-14-26-34c0-18 4-32 18-40Z" fill="${c.obj}"/>
      <path d="M88 62h24l-2 9H90Z" fill="${c.shade}" opacity=".5"/>
      <path d="M100 62V34M100 44l-14-12M100 50l16-14" stroke="${c.shade}" stroke-width="2.2" fill="none" opacity=".7"/>`;
      break;
    case 'candle':
      body = `${shadow}
      <rect x="68" y="92" width="64" height="62" rx="8" fill="${c.obj}"/>
      <rect x="68" y="92" width="64" height="12" rx="6" fill="${c.shade}" opacity=".35"/>
      <rect x="94" y="72" width="12" height="20" rx="3" fill="#f7f3e8"/>
      <path d="M100 66c5 4 5 9 0 12-5-3-5-8 0-12Z" fill="#f0b862"/>`;
      break;
    case 'cushion':
      body = `${shadow}
      <rect x="62" y="72" width="76" height="76" rx="16" fill="${c.obj}"/>
      <rect x="62" y="72" width="76" height="76" rx="16" fill="none" stroke="${c.shade}" stroke-width="1.4" opacity=".6"/>
      <path d="M80 90c14 6 26 6 40 0M80 130c14-6 26-6 40 0" stroke="${c.shade}" stroke-width="1.2" fill="none" opacity=".5"/>`;
      break;
    case 'texture':
      body = `<rect x="0" y="0" width="200" height="200" fill="${c.bg2}"/>
      <path d="M-20 130c40-30 80 10 120-16s70 0 120-26" stroke="${c.obj}" stroke-width="26" fill="none" opacity=".45"/>
      <path d="M-20 40c50 24 90-14 130 12s60 6 110-14" stroke="${c.obj}" stroke-width="10" fill="none" opacity=".3"/>`;
      break;
    case 'planter':
      body = `${shadow}
      <path d="M64 96h72l-8 58H72Z" fill="${c.obj}"/>
      <rect x="60" y="88" width="80" height="14" rx="6" fill="${c.obj}"/>
      <rect x="60" y="88" width="80" height="14" rx="6" fill="${c.shade}" opacity=".25"/>
      <path d="M100 88c0-22-14-30-24-36M100 88c2-20 16-26 26-34" stroke="${c.shade}" stroke-width="2" fill="none" opacity=".55"/>`;
      break;
    default:
      body = `${shadow}<rect x="64" y="64" width="72" height="72" rx="12" fill="${c.obj}"/>`;
  }
  return `<svg viewBox="0 0 200 200" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${c.bg1}"/><stop offset="1" stop-color="${c.bg2}"/>
    </linearGradient></defs>
    <rect width="200" height="200" fill="url(#${id})"/>
    ${body}
  </svg>`;
}

/* ============================================================
   2. 数据
   ============================================================ */
const IMGS = [
  { key: 'mug', kind: 'mug', i: 2, name: 'Ceramic Mug — Sand Glaze', alt: 'Ceramic mug in sand glaze, 12 oz, on a linen tablecloth.' },
  { key: 'shirt', kind: 'shirt', i: 0, name: 'Linen Shirt — Oatmeal', alt: 'Oatmeal linen shirt, relaxed fit, shown flat with sleeves folded.' },
  { key: 'tote', kind: 'bag', i: 4, name: 'Leather Tote — Tan', alt: 'Tan leather tote with two top handles and an open main compartment.' },
  { key: 'vase', kind: 'vase', i: 1, name: 'Stoneware Vase — Chalk', alt: 'Chalk-white stoneware vase with a narrow neck, holding three dried stems.' },
  { key: 'candle', kind: 'candle', i: 4, name: 'Soy Candle — Cedar', alt: 'Cedar-scented soy candle in an amber glass jar, 8 oz.' },
  { key: 'cushion', kind: 'cushion', i: 1, name: 'Linen Cushion — Sage', alt: 'Sage linen cushion cover, 18 by 18 inches, with a concealed zip.' },
  { key: 'planter', kind: 'planter', i: 3, name: 'Terracotta Planter — 6"', alt: 'Terracotta planter with a rolled rim, 6 inches wide.' },
  { key: 'divider', kind: 'texture', i: 5, name: 'Section divider — texture', alt: '' },
];

const STAGES = [
  { name: 'Products', recs: 1742 },
  { name: 'Collections', recs: 186 },
  { name: 'Articles', recs: 96 },
  { name: 'Files', recs: 462 },
];
const TOTAL_RECS = STAGES.reduce((s, x) => s + x.recs, 0); // 2486

const DONE = { total: 2486, noAlt: 1742, opt: 512, dec: 188, rev: 44 };

/* ============================================================
   3. 通用片段
   ============================================================ */
const shopLogo = `<svg viewBox="0 0 24 24"><path d="M15.6 4.2c-.1-.6-.6-1.1-1.2-1.1-.5 0-1 .3-1.4.8-.3-.4-.7-.7-1.2-.7-1 0-1.8 1-1.8 2.4v.4c-.9.2-1.5.5-1.6.6-.3.1-.3.2-.3.4L8.6 19l9.1 1.7 4-1V4.4l-6.1-.2Z" fill="#95BF47"/></svg>`;

const chrome = (crumb = 'AltText Magic') => `
  <div class="admin-top">
    <div class="shop-mark">${shopLogo}</div>
    <div class="crumb"><span>Apps</span><i>/</i><span class="on">${crumb}</span></div>
    <div class="top-right"><span class="pill">Northwind Supply</span></div>
  </div>`;

/* ---------- 环形图 ---------- */
const R = 92, SW = 26, C = 2 * Math.PI * R;
function donut(segs) {
  const total = segs.reduce((s, x) => s + x.v, 0) || 1;
  let acc = 0;
  const arcs = segs.map(s => {
    const len = (s.v / total) * C;
    const o = -acc;
    acc += len;
    return `<circle cx="125" cy="125" r="${R}" fill="none" stroke="${s.c}" stroke-width="${SW}"
      stroke-dasharray="${len - 2} ${C - len + 2}" stroke-dashoffset="${o}"
      transform="rotate(0 125 125)" stroke-linecap="butt"/>`;
  }).join('');
  return `<div class="donut">
    <svg width="250" height="250">${arcs}</svg>
    <div class="donut-c"><b>${nf(total)}</b><span>images</span></div>
  </div>`;
}
const SEGC = { noAlt: '#2f7cf6', opt: '#29845a', dec: '#98a1ad', rev: '#f0a35e' };

/* ---------- Dashboard ---------- */
function dashboard(v, opt = {}) {
  const total = v.total || 0;
  const segs = [
    { v: v.noAlt, c: SEGC.noAlt },
    { v: v.opt, c: SEGC.opt },
    { v: v.dec, c: SEGC.dec },
    { v: v.rev, c: SEGC.rev },
  ];
  const pct = n => (total ? Math.round((n / total) * 100) : 0);
  const scanning = !!opt.scanning;
  return `
  ${chrome()}
  <div class="app-body">
    <div class="page-head">
      <div>
        <h1>AltText Magic</h1>
        <p class="sub">northwind-supply.myshopify.com · ${scanning ? 'scanning now…' : 'last scanned 2 minutes ago'}</p>
      </div>
      <div class="page-actions">
        <button class="btn">${scanning ? 'Scanning…' : 'Re-scan catalogue'}</button>
        <button class="btn primary" data-act="process">Process Everything</button>
      </div>
    </div>

    <div class="stat-row">
      <div class="stat"><div class="k">Images in catalogue</div><div class="v" data-k="total">${total ? nf(total) : '—'}</div></div>
      <div class="stat"><div class="k"><i class="dotk" style="background:${SEGC.noAlt}"></i>No alt text</div><div class="v" data-k="noAlt">${total ? nf(v.noAlt) : '—'}<small>${total ? pct(v.noAlt) + '%' : ''}</small></div></div>
      <div class="stat"><div class="k"><i class="dotk" style="background:${SEGC.opt}"></i>Optimized</div><div class="v" data-k="opt">${total ? nf(v.opt) : '—'}<small>${total ? pct(v.opt) + '%' : ''}</small></div></div>
      <div class="stat"><div class="k"><i class="dotk" style="background:${SEGC.rev}"></i>Needs review</div><div class="v" data-k="rev">${total ? nf(v.rev) : '—'}<small>${total ? pct(v.rev) + '%' : ''}</small></div></div>
    </div>

    <div class="dash-grid">
      <div class="card card-pad">
        <h3 class="card-title">Catalogue health</h3>
        <p class="card-sub">Four groups, one number. Click a group to open its queue.</p>
        <div class="donut-wrap" data-donut>
          ${total ? donut(segs) : `<div class="donut scanning">
            <svg width="250" height="250"><circle cx="125" cy="125" r="${R}" fill="none" stroke="#eceef2" stroke-width="${SW}" stroke-dasharray="6 10"/></svg>
            <div class="donut-c"><b style="font-size:15px;font-weight:600;color:#8c8c8c">scanning…</b><span>four groups pending</span></div>
          </div>`}
          <div class="legend">
            <div class="lg-row" data-lg="noAlt"><i class="dotk" style="background:${SEGC.noAlt}"></i><span class="n">No alt text</span><span class="pct">${total ? pct(v.noAlt) + '%' : ''}</span><span class="cnt">${total ? nf(v.noAlt) : '—'}</span></div>
            <div class="lg-row" data-lg="opt"><i class="dotk" style="background:${SEGC.opt}"></i><span class="n">Optimized</span><span class="pct">${total ? pct(v.opt) + '%' : ''}</span><span class="cnt">${total ? nf(v.opt) : '—'}</span></div>
            <div class="lg-row" data-lg="dec"><i class="dotk" style="background:${SEGC.dec}"></i><span class="n">Decorative</span><span class="pct">${total ? pct(v.dec) + '%' : ''}</span><span class="cnt">${total ? nf(v.dec) : '—'}</span></div>
            <div class="lg-row" data-lg="rev"><i class="dotk" style="background:${SEGC.rev}"></i><span class="n">Needs review</span><span class="pct">${total ? pct(v.rev) + '%' : ''}</span><span class="cnt">${total ? nf(v.rev) : '—'}</span></div>
          </div>
        </div>
        <div class="timeline-note" data-updated>Last updated ${scanning ? 'just now' : '2 minutes ago'}</div>
      </div>

      <div style="display:flex; flex-direction:column; gap:18px">
        <div class="card quota-card">
          <h3 class="card-title">Monthly allowance</h3>
          <p class="card-sub">Drafts are charged only when produced.</p>
          <div class="q-bar"><i data-quota style="width:${total ? Math.round((v.noAlt / 5000) * 100) : 0}%"></i></div>
          <div class="q-line"><span>${total ? nf(v.noAlt) : 0} of 5,000 used</span><span>resets in 12 days</span></div>
        </div>
        <div class="card card-pad">
          <h3 class="card-title">Last scan</h3>
          <div style="font-size:12.5px; color:#616161; line-height:2.05; font-family:var(--mono)">
            <div>bulk operation · gid://shopify/BulkOperation/2941…</div>
            <div>records ${nf(total || 0)} · 4 stages</div>
            <div>mode <b style="color:#303030">read-only</b></div>
          </div>
        </div>
      </div>
    </div>

    <div class="queue-card card">
      <div class="queue-head">
        <div>
          <h3 class="card-title">Next in queue</h3>
          <p class="card-sub">${total ? 'The first images with no alt text, in catalogue order' : 'Waiting for the scan to finish'}</p>
        </div>
        <div class="queue-actions">
          <span class="queue-count">${total ? nf(v.noAlt) : '—'} waiting</span>
          <button class="btn sm">Open queue</button>
        </div>
      </div>
      <div class="queue-items">
        ${[0, 1, 2, 3, 4, 5].map(i => {
          const im = IMGS[i % 7];
          return `<div class="qi">
            <div class="qi-img">${art(im.kind, im.i)}</div>
            <div class="qi-name">${im.name}</div>
            <div class="qi-alt">${total ? (im.alt.length > 46 ? im.alt.slice(0, 46) + '…' : im.alt) : 'no alt text'}</div>
          </div>`;
        }).join('')}
      </div>
    </div>
  </div>`;
}

/* ---------- 候选列表 ---------- */
function candCard(img, idx, o = {}) {
  const badge = o.badge || ['new', 'Draft'][0];
  const badgeCls = o.badgeCls || 'new';
  const badgeTxt = o.badgeTxt || 'Drafted';
  return `
  <div class="cand" data-cand="${img.key}">
    <div class="cbx ${o.checked ? 'on' : ''}" data-cbx="${img.key}">
      <svg viewBox="0 0 14 14"><path d="M2.5 7.4 5.6 10.4 11.5 4.2" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </div>
    <div class="cand-img">${art(img.kind, img.i)}</div>
    <div class="cand-body">
      <div class="cand-top">
        <span class="nm">${img.name}</span>
        <span class="badge ${badgeCls}" data-badge>${badgeTxt}</span>
        <span class="cand-src">image · ${img.key}_2048x.jpg</span>
      </div>
      <div class="cand-alt" data-alt>${o.text !== undefined ? o.text : (img.alt || 'No alt text')}</div>
      <div class="cand-tools">
        <button class="mini">Edit</button>
        <button class="mini">Preview</button>
        <button class="mini" data-dec>Mark as decorative</button>
      </div>
    </div>
  </div>`;
}

function candidatesPage(o = {}) {
  const rows = [
    candCard(IMGS[0], 0, { checked: false, badgeTxt: 'Drafted', badgeCls: 'new' }),
    candCard(IMGS[1], 1, { checked: false, badgeTxt: 'Drafted', badgeCls: 'new' }),
    candCard(IMGS[2], 2, { checked: false, badgeTxt: 'Drafted', badgeCls: 'new' }),
    candCard(IMGS[3], 3, { checked: false, badgeTxt: 'Needs review', badgeCls: 'rev' }),
    candCard(IMGS[7], 7, { badgeTxt: 'Unclassified', badgeCls: 'dec', text: 'No alt text · pure texture, 2048×2048' }),
  ].join('');
  return `
  ${chrome('Candidates')}
  <div class="app-body">
    <div class="page-head">
      <div>
        <h1>Candidates</h1>
        <p class="sub">Review queue · nothing publishes from here by accident</p>
      </div>
      <div class="page-actions">
        <button class="btn">Export</button>
        <button class="btn primary">Publish selected</button>
      </div>
    </div>
    <div class="filters">
      <div class="select">All image groups <span class="arw">▼</span></div>
      <div class="tabs" data-tabs>
        <div class="tab on" data-tab="all">All <b>2,104</b></div>
        <div class="tab" data-tab="draft">Drafted <b>1,742</b></div>
        <div class="tab" data-tab="review">Needs review <b data-revcount>${o.rev ?? 44}</b></div>
        <div class="tab" data-tab="dec">Decorative <b>188</b></div>
      </div>
      <div style="margin-left:auto; font-size:12.5px; color:#8c8c8c">Showing 5 of 2,104</div>
    </div>
    <div class="cand-list">${rows}</div>
  </div>`;
}

/* ---------- 历史 ---------- */
function historyPage() {
  const rows = [
    ['Ceramic Mug — Sand Glaze', 'mug_2048x.jpg', '(empty)', 'Ceramic mug in sand glaze, 12 oz, on a linen tablecloth.'],
    ['Linen Shirt — Oatmeal', 'linen-shirt_2048x.jpg', '(empty)', 'Oatmeal linen shirt, relaxed fit, shown flat with sleeves folded.'],
    ['Leather Tote — Tan', 'tote-tan_2048x.jpg', 'leather bag', 'Tan leather tote with two top handles and an open main compartment.'],
    ['Collection — Table', 'table-banner_3200x.jpg', '(empty)', 'A linen-covered table set with two ceramic mugs and a stoneware vase.'],
    ['Stoneware Vase — Chalk', 'vase-chalk_2048x.jpg', '(empty)', 'Chalk-white stoneware vase with a narrow neck, holding three dried stems.'],
    ['Article — How we glaze', 'journal-glaze_1600x.jpg', 'glaze day', 'Hands dipping a stoneware vase into chalk-white glaze.'],
  ].map(([name, file, b, a]) => `
    <div class="trow">
      <div style="font-size:13px"><b>${name}</b><div style="font-size:11.5px;color:#8c8c8c;font-family:var(--mono);margin-top:3px">${file}</div></div>
      <div class="ba"><div class="b4">${b}</div><div class="af">${a}</div></div>
      <div style="font-size:11.5px;color:#8c8c8c;font-family:var(--mono)">batch_8841 · 1 credit</div>
      <div class="tstate">● written</div>
    </div>`).join('');
  return `
  ${chrome('History')}
  <div class="app-body">
    <div class="page-head">
      <div>
        <h1>Write-back history</h1>
        <p class="sub">Every write, with the value before and after</p>
      </div>
      <div class="page-actions"><button class="btn">Filter</button><button class="btn">Export CSV</button></div>
    </div>
    <div class="stat-row">
      <div class="stat"><div class="k">Records written</div><div class="v">1,742</div></div>
      <div class="stat"><div class="k">Failed / retried</div><div class="v">0<small>clean</small></div></div>
      <div class="stat"><div class="k">Credits spent</div><div class="v">1,742</div></div>
      <div class="stat"><div class="k">Batches</div><div class="v">18<small>locked</small></div></div>
    </div>
    <div class="table">
      <div class="trow th"><div>Image / record</div><div>Before → After</div><div>Batch</div><div style="text-align:right">State</div></div>
      ${rows}
    </div>
    <div class="hist-foot"><span>Showing 6 of 1,742 records</span><button class="btn sm">Load more</button></div>
  </div>`;
}

function billingPage(used) {
  return `
  ${chrome('Billing')}
  <div class="bill-wrap">
    <div style="display:flex;flex-direction:column;gap:18px">
      <div class="card plan-card">
        <div class="plan-name">Growth</div>
        <div class="plan-price">$19 / month · billed through Shopify</div>
        <div class="big-bar"><i data-billbar style="width:${Math.round((used / 5000) * 100)}%"></i></div>
        <div class="bill-nums"><span><b>${nf(used)}</b> of 5,000 generations used</span><span>resets in 12 days</span></div>
        <div class="pack"><b style="color:#303030">Top-up pack</b> — 2,000 extra generations for $9, added to this month. No plan change, no upgrade.</div>
      </div>
      <div class="card card-pad">
        <h3 class="card-title">What counts as a credit</h3>
        <p class="card-sub" style="line-height:1.75">One credit per draft that is actually produced. Re-scans are free, and credits are never spent on images marked decorative.</p>
      </div>
    </div>
    <div class="card card-pad">
      <h3 class="card-title">This month</h3>
      <div style="font-size:12.5px;color:#616161;line-height:2.1;font-family:var(--mono);margin-top:8px">
        <div>drafts produced &nbsp; 1,742</div>
        <div>published &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; 1,742</div>
        <div>rejected &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; 0</div>
        <div>top-ups &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; 0</div>
      </div>
    </div>
  </div>`;
}

/* ---------- Shopify 后台：商品媒体 ---------- */
function adminMediaPage() {
  const media = [0, 1, 2, 3, 4, 5].map(i =>
    `<div class="media-tile ${i === 0 ? 'sel' : ''}">${art(IMGS[i].kind, IMGS[i].i)}</div>`).join('');
  return `
  <div class="admin-top" style="background:#1a1a1a">
    <div class="shop-mark">${shopLogo}</div>
    <div class="crumb"><span>Products</span><i>/</i><span class="on">Ceramic Mug — Sand Glaze</span></div>
    <div class="top-right"><span class="pill">Northwind Supply</span></div>
  </div>
  <div class="app-body" style="padding-top:26px">
    <div class="page-head">
      <div>
        <h1>Ceramic Mug — Sand Glaze</h1>
        <p class="sub"><span style="color:#29845a">● Active</span> · SKU MUG-SAND-12 · $24.00</p>
      </div>
      <div class="page-actions"><button class="btn">Preview</button><button class="btn primary">Save</button></div>
    </div>
    <div style="display:flex;gap:26px">
      <div style="flex:1">
        <div style="font-size:13px;font-weight:600;margin:0 0 12px">Media · 6 files</div>
        <div class="media-grid" style="padding:0">${media}</div>
        <div style="margin-top:22px;font-size:12.5px;color:#616161;line-height:1.8;max-width:620px">
          Alt text is stored on the file itself, so it is reused everywhere this image appears.
        </div>
        <div class="prod-cards">
          <div class="prod-card">
            <div class="pc-title">Description</div>
            <div class="pc-body">A 12 oz mug thrown in small batches, glazed in a soft sand tone. Dishwasher safe.</div>
          </div>
          <div class="prod-card">
            <div class="pc-title">Pricing</div>
            <div class="pc-row"><span>Price</span><b>$24.00</b></div>
            <div class="pc-row"><span>Compare at</span><b>—</b></div>
            <div class="pc-row"><span>Cost per item</span><b>$8.40</b></div>
          </div>
          <div class="prod-card">
            <div class="pc-title">Inventory</div>
            <div class="pc-row"><span>SKU</span><b>MUG-SAND-12</b></div>
            <div class="pc-row"><span>Available</span><b>128</b></div>
            <div class="pc-row"><span>Location</span><b>Portland</b></div>
          </div>
        </div>
      </div>
      <div style="width:400px;position:relative">
        <div class="media-panel" style="position:static">
          <div class="mp-label">Alt text</div>
          <div class="mp-value" data-altfield>Ceramic mug in sand glaze, 12 oz, on a linen tablecloth.</div>
          <div style="font-size:11.5px;color:#29845a;margin-top:8px">● Saved</div>
          <div style="margin-top:16px">
            <div class="mp-row"><span>File</span><span>mug-sand-glaze_2048x.jpg</span></div>
            <div class="mp-row"><span>Dimensions</span><span>2048 × 2048</span></div>
            <div class="mp-row"><span>Size</span><span>486 KB</span></div>
            <div class="mp-row" style="border:0"><span>Updated</span><span>just now</span></div>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div class="element-hl" id="hlAdmin"></div>`;
}

function storefrontPage() {
  return `
  <div class="store-head">
    <div class="store-brand">Northwind Supply</div>
    <div class="store-links"><span>Shop</span><span>Collections</span><span>Journal</span><span>About</span></div>
    <div style="margin-left:auto;font-size:13px;color:#616161">Search &nbsp; Cart (0)</div>
  </div>
  <div class="store-hero">
    <div class="hero-img" id="heroImg">${art('mug', 2)}</div>
    <div class="hero-copy">
      <h1>Ceramic Mug</h1>
      <div class="price">$24.00 · Sand Glaze</div>
      <p>A 12 oz mug thrown in small batches, glazed in a soft sand tone. Dishwasher safe, made to be used every morning.</p>
      <button class="btn primary" style="margin-top:22px">Add to cart</button>
      <div style="margin-top:34px;font-size:12.5px;color:#8c8c8c;line-height:1.9">
        Free shipping over $60 · 30-day returns<br>Ships from Portland, OR
      </div>
    </div>
  </div>
  <div class="store-related">
    <div class="sr-title">Pairs well with</div>
    <div class="sr-row">
      ${[3, 4, 5, 6].map(i => `<div class="sr-item"><div class="sr-img">${art(IMGS[i].kind, IMGS[i].i)}</div><span>${IMGS[i].name.split('—')[0]}</span></div>`).join('')}
    </div>
  </div>
  <div class="devbar">
    <div class="dh"><span>Elements</span><span>Console</span><span>Network</span><span style="margin-left:auto">product page · rendered HTML</span></div>
    <div class="ln"><span class="tg">&lt;img</span></div>
    <div class="ln">&nbsp;&nbsp;src=<span class="st">"cdn.shopify.com/…/mug-sand-glaze_2048x.jpg"</span></div>
    <div class="ln hl" id="altLine">&nbsp;&nbsp;<span class="at">alt</span>=<span class="st">"Ceramic mug in sand glaze, 12 oz, on a linen tablecloth."</span></div>
    <div class="ln">&nbsp;&nbsp;width=<span class="st">"2048"</span> height=<span class="st">"2048"</span> loading=<span class="st">"lazy"</span><span class="tg">&gt;</span></div>
  </div>
  <div class="element-hl" id="hlStore"></div>
  <div class="element-tag" id="hlTag">img · alt</div>`;
}

/* ============================================================
   4. 场景定义
   ============================================================ */
const S = [];
const scene = (id, start, dur, cfg) => {
  cfg.id = id; cfg.start = start; cfg.dur = dur; cfg.end = start + dur;
  S.push(cfg);
  return cfg;
};

/* ---- S0 ---- */
scene('s0', 0, 12, {
  mount(root) {
    const cells = [];
    for (let i = 0; i < 84; i++) {
      const k = ['mug', 'shirt', 'bag', 'vase', 'candle', 'cushion', 'planter', 'texture'][i % 8];
      cells.push(`<div class="s0-tile">${art(k, i % 6)}</div>`);
    }
    $('#s0Grid', root).innerHTML = cells.join('');
  },
  render(p, t, root) {
    const g = $('#s0Grid', root);
    g.style.transform = `translateY(${-140 - p * 90}px)`;
    const copy = $('.s0-copy', root);
    copy.style.opacity = 0.2 + 0.8 * easeOut(seg(p, 0, .35));
    copy.style.transform = `translateY(${(1 - easeOut(seg(p, 0, .5))) * 16}px)`;
    $('.s0-line.dim', root).style.opacity = 0.35 + 0.65 * seg(p, .2, .55);
    $('.s0-gap', root).style.opacity = seg(p, .45, .8);
  },
  cursor: null,
});

/* ---- S1.1 App Store ---- */
scene('s11', 12, 20, {
  mount(root) {
    const cards = [
      { n: 'AltText Magic', d: 'AI alt text for every product image — scanned, generated, reviewed, published.', r: '4.9 (314)', hl: true, ic: 'AM', bg: 'linear-gradient(150deg,#4f7cf7,#7c4dff 62%,#a855f7)' },
      { n: 'Alt Text Optimizer', d: 'Bulk alt text for products and collections.', r: '4.7 (182)', ic: 'AT', bg: 'linear-gradient(150deg,#28a06a,#1f7d55)' },
      { n: 'Image Alt SEO', d: 'Add alt text and image metadata in bulk.', r: '4.5 (96)', ic: 'IA', bg: 'linear-gradient(150deg,#e08a3c,#c26a1f)' },
      { n: 'Catalogue Cleanup', d: 'Find duplicate images and missing metadata.', r: '4.6 (211)', ic: 'CC', bg: 'linear-gradient(150deg,#6b7280,#3f4652)' },
      { n: 'SEO Image Tags', d: 'Alt text, titles and filenames in one pass.', r: '4.4 (58)', ic: 'ST', bg: 'linear-gradient(150deg,#2ba9b8,#147a8a)' },
      { n: 'Alt Text Writer', d: 'AI drafts reviewed one by one before writing.', r: '4.3 (37)', ic: 'AW', bg: 'linear-gradient(150deg,#d15b8f,#a53b6b)' },
    ];
    $('#storeResults', root).innerHTML = cards.map(c => `
      <div class="res-card ${c.hl ? 'hl' : ''}">
        <div class="app-icon" style="background:${c.bg}">${c.ic}</div>
        <div class="res-body">
          <h3>${c.n}</h3><p>${c.d}</p>
          <div class="res-meta"><span class="stars">★★★★★</span><span>${c.r}</span><span>·</span><span>Free to install</span></div>
        </div>
      </div>`).join('');

    // 分类磁贴：填充 1080 画幅下半部，同时更像真实 App Store 页面
    const cats = [
      ['SEO & content', '128 apps'], ['Accessibility', '46 apps'],
      ['Store design', '312 apps'], ['Productivity', '204 apps'],
    ];
    $('#storeSearch', root).insertAdjacentHTML('beforeend', `
      <div class="store-cats">
        <div class="sc-title">Browse by category</div>
        <div class="sc-row">${cats.map(([n, c]) => `<div class="sc-tile"><b>${n}</b><span>${c}</span></div>`).join('')}</div>
      </div>`);
  },
  render(p, t, root) {
    const typed = $('.typed', root), caret = $('#caret', root);
    const str = 'alt text';
    const n = Math.round(seg(p, .03, .13) * str.length);
    typed.textContent = str.slice(0, n);
    caret.style.opacity = (Math.floor(t * 2) % 2 === 0) ? 1 : 0;

    const res = $('#storeResults', root);
    res.style.opacity = seg(p, .13, .22);
    res.style.transform = `translateY(${(1 - easeOut(seg(p, .13, .26))) * 14}px)`;

    const detail = $('#storeDetail', root);
    const dIn = seg(p, .5, .62);
    detail.style.opacity = easeOut(dIn);
    detail.style.transform = `translateY(${(1 - easeOut(dIn)) * 26}px)`;
    $('#storeSearch', root).style.opacity = 1 - seg(p, .48, .58);

    const ring = $('#installRing', root);
    const rOn = seg(p, .78, .86);
    ring.style.opacity = rOn * 0.95;
    const btn = $('#installBtn', root);
    if (btn && rOn > 0) {
      const b = btn.getBoundingClientRect(), v = $('#viewport').getBoundingClientRect();
      ring.style.left = (b.left - v.left - 14) + 'px';
      ring.style.top = (b.top - v.top - 12) + 'px';
      ring.style.width = (b.width + 28) + 'px';
      ring.style.height = (b.height + 24) + 'px';
    }
  },
  cursor: [[.02, '.store-searchbar'], [.12, '.store-searchbar'], [.3, '.res-card.hl'],
    [.44, '.res-card.hl'], [.6, '.detail-hero'], [.8, '#installBtn'], [1, '#installBtn']],
});

/* ---- S1.2 授权 ---- */
scene('s12', 32, 22, {
  mount(root) {
    // 背景沿用 App Store 详情页（S1.1 的静态结构直接复用，去掉 id 避免重复）
    const src = document.querySelector('.scene.s11 .store-frame');
    const bg = $('#s12bg', root);
    if (src) {
      bg.innerHTML = src.innerHTML.replace(/\sid="[^"]*"/g, '');
      const body = bg.querySelector('.store-body');
      const detail = bg.querySelector('.store-detail');
      if (body) body.style.display = 'none';
      if (detail) { detail.style.opacity = 1; detail.style.transform = 'none'; }
    }
    const perms = [
      ['Products', 'Read and modify product images and their alt text'],
      ['Files', 'Read and modify files stored in your store'],
      ['Content', 'Read and modify collections, articles and pages'],
    ];
    $('#oauthPerms', root).innerHTML = perms.map(([k, d]) => `
      <div class="perm"><div class="pic">${k[0]}</div><div class="ptxt"><b>${k}</b><span>${d}</span></div></div>`).join('');
    $('#skeletonApp', root).innerHTML = `
      <div class="sk-bar shimmer" style="width:240px"></div>
      <div class="sk-bar shimmer" style="width:360px;margin-bottom:28px"></div>
      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-bottom:18px">
        ${'<div class="sk-card shimmer" style="height:96px"></div>'.repeat(4)}
      </div>
      <div class="sk-card shimmer" style="height:320px"></div>`;
  },
  render(p, t, root) {
    const bg = $('#s12bg', root);
    bg.style.opacity = 1;
    const scrim = $('#s12scrim', root);
    scrim.style.opacity = seg(p, 0, .06) * (1 - seg(p, .74, .8));

    const card = $('#oauthCard', root);
    const inA = seg(p, .02, .1);
    card.style.opacity = seg(p, 0, .05) * (1 - seg(p, .72, .78));
    card.style.transform = `translate(-50%,-50%) scale(${lerp(.96, 1, easeOut(inA))})`;

    $$('.perm', root).forEach((el, i) => {
      const o = seg(p, .1 + i * .09, .18 + i * .09);
      el.style.opacity = lerp(.25, 1, o);
      el.style.transform = `translateX(${(1 - o) * 8}px)`;
    });

    const chip = $('#s12chip', root);
    chip.style.opacity = seg(p, .46, .54) * (1 - seg(p, .72, .78));
    chip.style.left = '50%';
    chip.style.top = '84%';
    chip.style.transform = 'translateX(-50%)';

    const sk = $('#skeletonApp', root);
    sk.style.opacity = seg(p, .78, .86);
  },
  cursor: [[.02, '#oauthPerms'], [1, '#oauthApprove']],
  clicks: [.72],
});

/* ---- S1.3 onboarding ---- */
const SCOPES = [
  { n: 'Product media', d: '1,742 images', on: true },
  { n: 'Collections', d: '186 banners', on: true },
  { n: 'Articles', d: '96 covers', on: true },
  { n: 'Files', d: '462 files', on: true },
];
scene('s13', 54, 28, {
  mount(root) {
    $('#scopeGrid', root).innerHTML = SCOPES.map((s, i) => `
      <div class="scope" data-scope="${i}">
        <span class="sbox">${s.on ? '<svg viewBox="0 0 14 14"><path d="M2.5 7.4 5.6 10.4 11.5 4.2" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' : ''}</span>
        <span><b>${s.n}</b><i>${s.d}</i></span>
      </div>`).join('');
    // 注入 onboarding 专用样式
    const st = document.createElement('style');
    st.textContent = `
      .onb{width:840px; margin:0 auto; background:#fff; border:1px solid #e3e3e3; border-radius:14px;
        box-shadow:0 1px 0 rgba(26,26,26,.07),0 1px 3px rgba(26,26,26,.06); padding:40px 46px 34px;}
      .onb-kicker{font-size:11.5px; letter-spacing:.12em; text-transform:uppercase; color:#005bd3; margin-bottom:10px;}
      .onb h1{margin:0 0 12px; font-size:27px; letter-spacing:-.025em;}
      .onb-lead{margin:0 0 26px; font-size:14.5px; color:#616161; line-height:1.65;}
      .onb-reads{display:grid; grid-template-columns:1fr 1fr; gap:24px; padding:20px 22px; border:1px solid #e3e3e3; border-radius:11px;}
      .reads-title{margin-bottom:10px;}
      .k{font-size:11px; letter-spacing:.1em; text-transform:uppercase; padding:4px 9px; border-radius:20px;}
      .k.read{background:#ebf1fd; color:#005bd3;} .k.write{background:#e6f3ec; color:#29845a;}
      .reads-col ul{margin:0; padding-left:17px; font-size:13px; color:#454545; line-height:1.95;}
      .onb-scopes{margin-top:26px;}
      .scopes-label{font-size:12.5px; font-weight:600; margin-bottom:11px;}
      .scope-grid{display:grid; grid-template-columns:repeat(2,1fr); gap:11px;}
      .scope{display:flex; gap:12px; align-items:flex-start; border:1px solid #e3e3e3; border-radius:10px; padding:13px 15px;}
      .sbox{width:19px;height:19px;border-radius:5px;background:#303030;display:grid;place-items:center;flex:none;margin-top:1px;}
      .sbox svg{width:12px;height:12px;}
      .scope b{display:block; font-size:13.5px;} .scope i{font-style:normal; font-size:11.5px; color:#8c8c8c; font-family:var(--mono);}
      .checkline{display:flex; gap:12px; align-items:flex-start; margin-top:26px; padding-top:22px; border-top:1px solid #efefef; font-size:13.5px; color:#303030;}
      .checkline .box{width:20px;height:20px;border-radius:5px;border:1.5px solid #c9ced6;background:#fff;flex:none;display:grid;place-items:center;}
      .checkline .box svg{width:12px;height:12px; opacity:0;}
      .checkline .box.on{background:#303030;border-color:#303030;} .checkline .box.on svg{opacity:1;}
      .onb-foot{display:flex; align-items:center; gap:16px; margin-top:24px;}
      .foot-note{font-size:12.5px; color:#8c8c8c;}
    `;
    root.appendChild(st);
  },
  render(p, t, root) {
    const onb = $('.onb', root);
    onb.style.transform = `translateY(${-seg(p, .02, .3) * 56}px)`;
    const box = $('#confirmBox', root);
    const on = seg(p, .42, .46) > 0.5;
    box.classList.toggle('on', on);
    const btn = $('#startScanBtn', root);
    btn.classList.toggle('disabled', !on);
    $$('.scope', root).forEach((el, i) => {
      const hover = p > .52 + i * .05 && p < .56 + i * .05;
      el.style.borderColor = hover ? '#303030' : '#e3e3e3';
      el.style.boxShadow = hover ? '0 0 0 2px rgba(48,48,48,.08)' : 'none';
    });
    if (p > .1) btn.style.transform = 'none';
  },
  cursor: [[.02, '.onb-lead'], [.3, '#confirmRow'], [.42, '#confirmBox'], [.52, '[data-scope="0"]'],
    [.57, '[data-scope="1"]'], [.62, '[data-scope="2"]'], [.67, '[data-scope="3"]'],
    [.86, '#startScanBtn'], [1, '#startScanBtn']],
  clicks: [.42, .9],
});

/* ---- 扫描浮窗渲染 ---- */
function scanFloatRender(root, frac, opts = {}) {
  const processed = Math.round(TOTAL_RECS * frac);
  const found = frac > .04 ? TOTAL_RECS : Math.round(TOTAL_RECS * frac * 3);
  const remaining = Math.max(0, TOTAL_RECS - processed);
  const bar = opts.bar === 22 ? $('#sfBar22', root) : $('#sfBar', root);
  if (bar) bar.style.width = (frac * 100).toFixed(2) + '%';
  const counts = opts.counts === 22 ? $('#sfCounts22', root) : $('#sfCounts', root);
  if (counts) counts.innerHTML = `<span>found <b>${nf(found)}</b></span><span>processed <b>${nf(processed)}</b></span><span>left <b>${nf(remaining)}</b></span>`;

  const stageEl = $('#sfStages', root);
  if (!stageEl) return;
  const bounds = [.56, .68, .82, 1];
  let acc = 0;
  stageEl.innerHTML = STAGES.map((s, i) => {
    const st = acc; acc = bounds[i];
    const done = frac >= st + .0001 && frac > bounds[i] - 0.0001;
    const running = frac >= st && frac < bounds[i];
    const cls = frac >= bounds[i] ? 'done' : running ? 'run' : '';
    const localF = clamp((frac - st) / (bounds[i] - st));
    const cnt = frac >= bounds[i] ? nf(s.recs) : running ? nf(Math.round(s.recs * localF)) : '—';
    return `<div class="stg ${cls}"><i class="sd"></i><span>${s.name}</span><span class="sc">${cnt}</span></div>`;
  }).join('');
}

/* ---- S2.1 扫描中 ---- */
scene('s21', 82, 40, {
  mount(root) {
    $('#dash21', root).innerHTML = dashboard({ total: 0 }, { scanning: true });
    $('#tagRail', root).innerHTML = ['Products', 'Collections', 'Articles', 'Files']
      .map((n, i) => `<div class="rail-tag" data-tag="${i}">${n}</div>`).join('');
  },
  render(p, t, root) {
    const frac = .78 * easeInOut(clamp(p * 1.02));
    scanFloatRender(root, frac);
    const processed = Math.round(TOTAL_RECS * frac);
    const d = $('#dash21', root);
    const set = (k, v) => { const el = $(`[data-k="${k}"]`, d); if (el) el.textContent = v; };
    set('total', nf(processed));
    const bars = [[.56, '1'], [.68, '2'], [.82, '3']];
    $$('.rail-tag', root).forEach((el, i) => {
      const on = frac >= [0, .56, .68, .82][i];
      el.classList.toggle('on', on);
    });
  },
  cursor: [[.02, '.sf-head'], [.3, '#sfStages'], [.55, '#sfCounts'], [.75, '.stat-row'], [1, '#sfCounts']],
});

/* ---- S2.2 可离场 ---- */
scene('s22', 122, 20, {
  mount(root) {
    $('#dash22', root).innerHTML = dashboard({ total: 0 }, { scanning: true });
    $('#productsPage', root).innerHTML = `
      ${chrome('Products')}
      <div class="app-body" style="padding-top:26px">
        <div class="page-head">
          <div><h1>Products</h1><p class="sub">2,486 products</p></div>
          <div class="page-actions"><button class="btn">Export</button><button class="btn primary">Add product</button></div>
        </div>
        <div class="table">
          ${'<div class="trow" style="grid-template-columns:1fr 160px 140px"><div style="font-weight:600">Product name</div><div>Status</div><div style="text-align:right">Inventory</div></div>'.replace('Product name', 'Product')}
          ${IMGS.slice(0, 5).map(i => `<div class="trow" style="grid-template-columns:1fr 160px 140px">
            <div style="display:flex;gap:12px;align-items:center"><span style="width:38px;height:38px;border-radius:6px;overflow:hidden;display:block">${art(i.kind, i.i)}</span><b style="font-weight:600">${i.name}</b></div>
            <div><span class="badge ok">Active</span></div>
            <div style="text-align:right;color:#616161">In stock</div></div>`).join('')}
        </div>
      </div>`;
  },
  render(p, t, root) {
    // 0-.12 点击另一个标签；.12-.55 停留在 Products；.55 切回
    const away = p > .1 && p < .48;
    $('#tabApp', root).classList.toggle('on', !away);
    $('#tabShop', root).classList.toggle('on', away);
    $('#productsPage', root).style.display = away ? 'block' : 'none';
    $('#dash22', root).style.display = away ? 'none' : 'block';
    $('#dash22', root).style.top = '44px';
    $('#scanFloat22', root).style.opacity = p < .08 ? 1 : (away ? 0 : seg(p, .48, .56));

    // 离开期间任务继续推进
    const frac = away ? lerp(.78, .88, seg(p, .1, .48)) : (p < .48 ? .78 : lerp(.88, .94, seg(p, .5, .95)));
    scanFloatRender(root, frac, { bar: 22, counts: 22 });
    const d = $('#dash22', root);
    const el = $('[data-k="total"]', d);
    if (el) el.textContent = nf(Math.round(TOTAL_RECS * frac));

    const toast = $('#reattachToast', root);
    const tin = seg(p, .56, .64);
    toast.style.opacity = tin * (1 - seg(p, .95, 1));
    toast.style.transform = `translate(-50%,${lerp(16, 0, easeOut(tin))}px)`;
  },
  cursor: [[.04, '#tabShop'], [.12, '#tabShop'], [.5, '#tabApp'], [.56, '#tabApp'], [1, '#scanFloat22']],
  clicks: [.1, .54],
});

/* ---- S2.3 结果 ---- */
scene('s23', 142, 30, {
  mount(root) {
    $('#dash23', root).innerHTML = dashboard(DONE);
  },
  render(p, t, root) {
    const rows = $$('.lg-row', root);
    const order = ['noAlt', 'opt', 'dec', 'rev'];
    rows.forEach((el, i) => {
      const win = seg(p, .18 + i * .09, .24 + i * .09) - seg(p, .27 + i * .09, .34 + i * .09);
      el.style.background = win > .3 ? '#f7f8fa' : 'transparent';
    });
    const note = $('[data-updated]', root);
    if (note) note.style.opacity = seg(p, .9, 1) * .6 + .4;
    // 扇区光标由 cursor 关键帧驱动
    const donutEl = $('[data-donut]', root);
    if (donutEl) {
      const s = .18 + .36 * seg(p, .1, .9);
      donutEl.style.transform = `scale(${1 + .02 * s})`;
    }
  },
  cursor: [[.1, '.donut'], [.22, '.donut'], [.34, '[data-lg="noAlt"]'], [.46, '[data-lg="opt"]'],
    [.58, '[data-lg="dec"]'], [.7, '[data-lg="rev"]'], [.84, '.quota-card'], [1, '[data-updated]']],
});

/* ---- S2.4 只读 ---- */
scene('s24', 172, 12, {
  mount(root) { $('#dash24', root).innerHTML = dashboard(DONE); },
  render(p, t, root) {
    const c = $('#readonlyCard', root);
    const o = seg(p, .18, .3);
    c.style.opacity = o;
    c.style.transform = `translate(-50%,-50%) scale(${lerp(.98, 1, easeOut(o))})`;
  },
  cursor: null,
});

/* ---- S3.1 预检 ---- */
scene('s31', 184, 28, {
  mount(root) { $('#dash31', root).innerHTML = dashboard(DONE); },
  render(p, t, root) {
    const scrim = $('#s31scrim', root);
    const m = seg(p, .12, .2);
    scrim.style.opacity = m;
    const modal = $('#preflight', root);
    modal.style.opacity = m;
    modal.style.transform = `translate(-50%,-50%) scale(${lerp(.97, 1, easeOut(m))})`;
    const rows = ['#pfGen', '#pfReady', '#pfCred'];
    rows.forEach((s, i) => {
      const el = $(s, root);
      const o = seg(p, .22 + i * .07, .3 + i * .07);
      el.style.opacity = lerp(.3, 1, o);
    });
    const chip = $('#s31chip', root);
    chip.style.opacity = seg(p, .5, .6);
    chip.style.left = '250px'; chip.style.top = '392px'; chip.style.transform = 'none';
    const cred = $('#pfCred', root);
    const ring = seg(p, .62, .72);
    cred.style.boxShadow = ring > 0 ? `0 0 0 2px rgba(0,91,211,${.35 * ring})` : 'none';
    cred.style.background = ring > .4 ? '#f5f9ff' : '#fff';
  },
  cursor: [[.02, '[data-act="process"]'], [.1, '[data-act="process"]'], [.24, '#pfGen'],
    [.36, '#pfReady'], [.5, '#pfCred'], [.66, '#pfCred'], [1, '.modal-foot']],
  clicks: [.1],
});

/* ---- S3.2 生成 ---- */
const GEN_N = 11;
// 生成中的列表要避免重名：11 条各不相同，才像在跑 1,742 张图
const GEN_LIST = [
  IMGS[0], IMGS[1], IMGS[2], IMGS[3], IMGS[4], IMGS[5], IMGS[6],
  { name: 'Wool Throw — Fog', kind: 'cushion', i: 3 },
  { name: 'Glass Carafe — Clear', kind: 'vase', i: 4 },
  { name: 'Oak Board — Large', kind: 'planter', i: 0 },
  { name: 'Cotton Towel — Chalk', kind: 'shirt', i: 5 },
];
scene('s32', 212, 48, {
  mount(root) {
    $('#genList', root).innerHTML = Array.from({ length: GEN_N }).map((_, i) => {
      const im = GEN_LIST[i % GEN_LIST.length];
      return `<div class="gl-row" data-gl="${i}">
        <div class="gl-thumb">${art(im.kind, im.i)}</div>
        <div style="min-width:0"><div class="gl-name">${im.name}</div><div class="gl-meta">image · ${(im.key || 'media')}_${2000 + i}_x.jpg</div></div>
        <div class="gl-state pend" data-state="${i}">queued</div>
      </div>`;
    }).join('');

    const im = IMGS[0];
    $('#genFocus', root).innerHTML = `
      <div class="gf-top">
        <div class="gf-img">${art(im.kind, im.i)}</div>
        <div class="gf-info">
          <b>${im.name}</b>
          <span>Product · MUG-SAND-12 · $24.00</span>
          <span>Collection · Table</span>
          <span>Variant · Sand Glaze / 12 oz</span>
        </div>
      </div>
      <div class="gf-alt">
        <div class="gf-label">Alt text draft</div>
        <div class="gf-text" id="gfText"></div>
        <div class="gf-check" id="gfCheck"></div>
      </div>
      <div class="gf-facts">
        <div><span>Read</span><b>title · variant · collection · product copy</b></div>
        <div><span>Language</span><b>store default · English</b></div>
        <div><span>Rules</span><b>no materials, colours or claims that aren't in the data</b></div>
      </div>
      <div class="gf-recent">
        <div class="gf-label">Just drafted</div>
        <div class="gfr-row">
          ${[1, 2, 3, 4, 5].map(i => `<div class="gfr-thumb">${art(IMGS[i].kind, IMGS[i].i)}</div>`).join('')}
        </div>
      </div>`;
  },
  render(p, t, root) {
    const prog = easeInOut(seg(p, .02, .92));
    const done = Math.round(1742 * prog);
    $('#genCount', root).textContent = `${nf(done)} of 1,742`;
    $('#genBar', root).style.width = (prog * 100).toFixed(2) + '%';

    // 左侧草稿逐条浮现
    $$('.gl-row', root).forEach((el, i) => {
      const o = seg(p, .04 + i * .055, .09 + i * .055);
      el.style.opacity = o;
      el.style.transform = `translateY(${(1 - easeOut(o)) * 10}px)`;
      const st = $(`[data-state="${i}"]`, root);
      if (st && o > .55) {
        st.textContent = 'drafted · 1.2s';
        st.classList.remove('pend');
      }
    });

    // 焦点卡片打字机
    const text = IMGS[0].alt;
    const n = Math.round(seg(p, .06, .42) * text.length);
    const gfText = $('#gfText', root);
    const shown = text.slice(0, n);
    const rest = text.slice(n);
    gfText.innerHTML = shown + (rest ? `<span class="cw">${rest.split(' ')[0]}</span>` : '');

    // 校验标记
    const chk = $('#gfCheck', root);
    const c1 = seg(p, .5, .56), c2 = seg(p, .6, .66);
    chk.innerHTML =
      `<span style="opacity:${c1}">✓ product title matched</span>
       <span style="opacity:${c2}">✓ variant & collection matched</span>`;

    const chip = $('#s32chip', root);
    chip.style.opacity = seg(p, .58, .66);
    chip.style.left = '1032px'; chip.style.top = '514px'; chip.style.transform = 'none';
  },
  cursor: [[.02, '#genList'], [.45, '#genFocus'], [.55, '#gfText'], [1, '#gfText']],
});

/* ---- 候选页场景通用渲染 ---- */
scene('s33', 260, 30, {
  mount(root) { $('#candMgmt', root).innerHTML = candidatesPage(); },
  render(p, t, root) {
    // tab 切换
    const tabs = $$('.tab', root);
    const reviewOn = p > .13;
    tabs.forEach(el => el.classList.toggle('on', el.dataset.tab === (reviewOn ? 'review' : 'all')));

    // 编辑第二条草稿：把 relaxed 删掉再打回来
    const card = $('[data-cand="shirt"]', root);
    const altEl = $('[data-alt]', card);
    const editing = p > .22;
    altEl.classList.toggle('editing', editing);
    const base = 'Oatmeal linen shirt, ';
    const tail = ' fit, shown flat with sleeves folded.';
    if (p < .26) {
      altEl.innerHTML = base + 'relaxed' + tail;
    } else if (p < .42) {
      const typed = 'relaxed'.slice(0, Math.round(seg(p, .26, .4) * 7));
      altEl.innerHTML = base + typed + `<span class="caret-i"></span>` + tail;
    } else {
      altEl.innerHTML = base + 'relaxed' + tail;
    }

    // 勾选三条
    const checks = ['mug', 'shirt', 'tote'];
    let n = 0;
    checks.forEach((k, i) => {
      const on = p > .48 + i * .07;
      const box = $(`[data-cbx="${k}"]`, root);
      if (box) box.classList.toggle('on', on);
      if (on) n++;
    });
    const bar = $('#bulkbar', root);
    const bin = seg(p, .48, .56);
    bar.style.opacity = bin;
    bar.style.transform = `translate(-50%,${lerp(14, 0, easeOut(bin))}px)`;
    $('#selCount', root).textContent = n;
    $('#selCount2', root).textContent = n;
  },
  cursor: [[.02, '[data-tab="review"]'], [.12, '[data-tab="review"]'], [.26, '[data-cand="shirt"] [data-alt]'],
    [.34, '[data-cand="shirt"] [data-alt]'], [.5, '[data-cbx="mug"]'], [.57, '[data-cbx="shirt"]'],
    [.64, '[data-cbx="tote"]'], [.78, '#bulkbar .btn'], [1, '#bulkbar .btn']],
  clicks: [.12, .48, .55, .62],
});

/* ---- S3.4 装饰性 ---- */
scene('s34', 290, 18, {
  mount(root) { $('#candMgmt34', root).innerHTML = candidatesPage(); },
  render(p, t, root) {
    const card = $('[data-cand="divider"]', root);
    const marked = p > .45;
    const badge = $('[data-badge]', card);
    if (marked) { badge.textContent = 'Decorative'; badge.className = 'badge dec'; }
    else { badge.textContent = 'Unclassified'; badge.className = 'badge rev'; }
    const altEl = $('[data-alt]', card);
    altEl.textContent = marked ? 'Marked decorative · excluded from generation' : 'No alt text · pure texture, 2048×2048';
    altEl.style.opacity = marked ? .55 : 1;
    card.style.opacity = marked ? .78 : 1;

    const decBtn = $('[data-dec]', card);
    decBtn.classList.toggle('on', marked);
    decBtn.textContent = marked ? 'Decorative ✓' : 'Mark as decorative';

    const rc = $('[data-revcount]', root);
    if (rc) rc.textContent = marked ? '43' : '44';

    const chip = $('#s34chip', root);
    chip.style.opacity = seg(p, .5, .62);
    chip.style.left = '50%'; chip.style.top = '74%'; chip.style.transform = 'translateX(-50%)';
  },
  cursor: [[.02, '[data-cand="divider"]'], [.28, '[data-cand="divider"] [data-dec]'],
    [.44, '[data-cand="divider"] [data-dec]'], [.62, '[data-tab="review"]'], [1, '[data-tab="review"]']],
  clicks: [.44],
});

/* ---- S4.1 影响面 ---- */
scene('s41', 308, 24, {
  mount(root) {
    $('#candMgmt41', root).innerHTML = candidatesPage();
    $('#impactGrid', root).innerHTML = [
      ['Images', '1,742'], ['Collections', '18'], ['Articles', '24'], ['Pages', '6'],
    ].map(([k, v]) => `<div class="imp"><div class="k">${k}</div><div class="v">${v}</div></div>`).join('');
    $('#impactSample', root).innerHTML = [
      ['image', 'mug-sand-glaze_2048x.jpg', 'Ceramic mug in sand glaze, 12 oz, on a linen tablecloth.'],
      ['image', 'linen-shirt_2048x.jpg', 'Oatmeal linen shirt, relaxed fit, shown flat with sleeves folded.'],
      ['collection', 'collection · Table', 'A linen-covered table set with two ceramic mugs.'],
      ['article', 'journal · How we glaze', 'Hands dipping a stoneware vase into chalk-white glaze.'],
    ].map(([t, s, a]) => `<div class="is-row"><span class="t">${t}</span><span class="s">${s}</span><span class="s" style="flex:1.4;color:#303030">${a}</span></div>`).join('');
  },
  render(p, t, root) {
    const scrim = $('#s41scrim', root);
    const m = seg(p, .06, .14);
    scrim.style.opacity = m * (1 - seg(p, .86, .94));
    const modal = $('#impact', root);
    modal.style.opacity = m * (1 - seg(p, .86, .94));
    modal.style.transform = `translate(-50%,-50%) scale(${lerp(.97, 1, easeOut(m))})`;

    $$('#impactSample .is-row', root).forEach((el, i) => {
      const o = seg(p, .18 + i * .05, .26 + i * .05);
      el.style.opacity = lerp(.25, 1, o);
    });
    const btn = $('#pubBtn', root);
    btn.style.transform = p > .82 ? 'scale(.97)' : 'none';

    const chip = $('#s41chip', root);
    chip.style.opacity = seg(p, .2, .3) * (1 - seg(p, .86, .92));
    chip.style.left = '50%'; chip.style.top = '22%'; chip.style.transform = 'translateX(-50%)';
  },
  cursor: [[.02, '#impactSample'], [.2, '#impactGrid'], [.4, '#impactSample'], [.6, '.impact-note'],
    [.84, '#pubBtn'], [1, '#pubBtn']],
  clicks: [.84],
});

/* ---- S4.2 写回 ---- */
const WB_ROWS = [
  'mug-sand-glaze_2048x.jpg', 'linen-shirt_2048x.jpg', 'tote-tan_2048x.jpg',
  'vase-chalk_2048x.jpg', 'candle-cedar_2048x.jpg', 'cushion-sage_2048x.jpg',
];
scene('s42', 332, 26, {
  mount(root) {
    $('#candMgmt42', root).innerHTML = candidatesPage();
    $$('[data-cbx]', root).forEach(el => el.classList.add('on'));
    $('#wbRows', root).innerHTML = WB_ROWS.map((f, i) =>
      `<div class="wr" data-wr="${i}"><span class="ok">✓</span><span class="p">${f}</span><span>alt written</span></div>`).join('');
  },
  render(p, t, root) {
    const prog = easeInOut(seg(p, .04, .92));
    const done = Math.round(1742 * prog);
    $('#wbDone', root).textContent = nf(done);
    $('#wbBar', root).style.width = (prog * 100).toFixed(2) + '%';

    $$('.wr', root).forEach((el, i) => {
      const o = seg(p, .1 + i * .1, .16 + i * .1);
      el.style.opacity = o;
    });

    // 点禁用按钮：按下但无反馈
    const btn = $('#wbBtn', root);
    const press = [.56, .66].some(k => Math.abs(p - k) < .015);
    btn.style.transform = press ? 'scale(.96)' : 'none';

    const chip = $('#s42chip', root);
    chip.style.opacity = seg(p, .5, .6);
    chip.style.left = '46%'; chip.style.top = '70%'; chip.style.transform = 'translateX(-50%)';
  },
  cursor: [[.02, '#wbRows'], [.3, '#wbBar'], [.55, '#wbBtn'], [.68, '#wbRows'], [1, '#wbRows']],
  clicks: [.56, .66],
});

/* ---- S4.3 验证 ---- */
scene('s43', 358, 22, {
  mount(root) {
    $('#admView', root).innerHTML = adminMediaPage();
    $('#storeView', root).innerHTML = storefrontPage();
  },
  render(p, t, root) {
    const sw = seg(p, .5, .58);
    const adm = $('#admView', root), store = $('#storeView', root);
    adm.style.opacity = 1 - sw;
    store.style.opacity = sw;
    adm.style.display = sw > .99 ? 'none' : 'block';

    // 后台：点击媒体缩略图 → 面板高亮
    const panel = $('#admView .media-panel', root);
    if (panel) {
      const hl = seg(p, .22, .3);
      panel.style.boxShadow = `0 14px 34px rgba(0,0,0,${.1 + .1 * hl})`;
      panel.style.borderColor = hl > .5 ? '#c9ced6' : '#e3e3e3';
      const altf = $('[data-altfield]', root);
      if (altf) altf.style.borderColor = hl > .5 ? '#29845a' : '#efefef';
    }
    // 前台：元素高亮框
    const hl = $('#hlStore', root), tag = $('#hlTag', root);
    const hero = $('#heroImg', root);
    const on = seg(p, .72, .8);
    if (hero) {
      const b = hero.getBoundingClientRect(), v = $('#viewport').getBoundingClientRect();
      hl.style.left = (b.left - v.left) + 'px';
      hl.style.top = (b.top - v.top) + 'px';
      hl.style.width = b.width + 'px';
      hl.style.height = b.height + 'px';
      hl.style.opacity = on;
      tag.style.left = (b.left - v.left) + 'px';
      tag.style.top = (b.top - v.top - 26) + 'px';
      tag.style.opacity = on;
    }
    const line = $('#altLine', root);
    if (line) line.style.background = on > .2 ? 'rgba(122,162,247,.22)' : 'rgba(122,162,247,.16)';
  },
  cursor: [[.02, '#admView .media-tile'], [.2, '#admView .media-panel'], [.34, '[data-altfield]'],
    [.52, '#storeView .store-head'], [.7, '#heroImg'], [.82, '#altLine'], [1, '#altLine']],
  clicks: [.18, .52],
});

/* ---- S5.1 历史 / 计费 ---- */
scene('s51', 380, 24, {
  mount(root) {
    $('#histMgmt', root).innerHTML = historyPage();
    $('#billingView', root).innerHTML = billingPage(1742);
  },
  render(p, t, root) {
    const b = seg(p, .5, .56);
    $('#histMgmt', root).style.display = b > .99 ? 'none' : 'block';
    $('#histMgmt', root).style.opacity = 1 - b;
    $('#billingView', root).style.display = b > .01 ? 'block' : 'none';
    $('#billingView', root).style.opacity = b;
    const bar = $('[data-billbar]', root);
    if (bar) bar.style.width = (lerp(0, 34.8, seg(p, .62, .9))) + '%';
  },
  cursor: [[.02, '.trow:nth-child(2) .ba'], [.24, '.trow:nth-child(3) .ba'], [.44, '[data-billbar]'],
    [.66, '[data-billbar]'], [.84, '.pack'], [1, '.pack']],
  clicks: [.52],
});

/* ---- S5.2 CTA ---- */
scene('s52', 404, 18, {
  mount(root) {
    $('#dash52', root).innerHTML = dashboard({ total: 2486, noAlt: 1124, opt: 1130, dec: 188, rev: 44 });
  },
  render(p, t, root) {
    const veil = $('#s52veil', root);
    veil.style.opacity = seg(p, .1, .22) * .9;
    const c = $('#ctaCard', root);
    const o = seg(p, .16, .3);
    c.style.opacity = o;
    c.style.transform = `translate(-50%,-50%) scale(${lerp(.97, 1, easeOut(o))})`;
    $('#ctaGlow', root).style.opacity = 0;
    $('#dash52', root).style.filter = `blur(${seg(p, .1, .25) * 2.4}px)`;
  },
  cursor: null,
});

/* ============================================================
   5. 字幕
   ============================================================ */
const captionEl = () => $('#caption');
const captionText = () => $('#captionText');
let lastCue = -1;

/* ============================================================
   6. 光标 / 点击
   ============================================================ */
const cursorEl = () => $('#cursor');
function resolve(sel) {
  if (typeof sel === 'number') return { x: sel, y: 0 };
  // 优先在当前激活场景内解析，避免多个场景共用同名节点时取错
  const active = document.querySelector('.scene.on');
  const el = (active && active.querySelector(sel)) || document.querySelector(sel);
  if (!el) return null;
  const b = el.getBoundingClientRect();
  if (b.width === 0 && b.height === 0) return null;
  return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
}
function cursorPos(keys, p) {
  const pts = keys.map(([pp, sel]) => ({ p: pp, sel }));
  let a = pts[0], b = pts[pts.length - 1];
  for (let i = 0; i < pts.length - 1; i++) {
    if (p >= pts[i].p && p <= pts[i + 1].p) { a = pts[i]; b = pts[i + 1]; break; }
  }
  const A = resolve(a.sel), B = resolve(b.sel);
  if (!A || !B) return null;
  const local = b.p === a.p ? 0 : seg(p, a.p, b.p);
  const e = easeInOut(local);
  return { x: lerp(A.x, B.x, e), y: lerp(A.y, B.y, e) };
}

/* ============================================================
   7. 引擎
   ============================================================ */
const DURATION = S[S.length - 1].start + S[S.length - 1].dur; // 422

function seek(t) {
  t = clamp(t, 0, DURATION);
  const sc = S.find(s => t >= s.start && t < s.end) || S[S.length - 1];
  // 场景切换
  $$('.scene').forEach(el => {
    const on = el.dataset.scene === sc.id;
    if (el.classList.contains('on') !== on) {
      el.classList.toggle('on', on);
      if (on && sc.mount && !el.dataset.mounted) {
        sc.mount(el);
        el.dataset.mounted = '1';
      }
    }
  });
  const p = clamp((t - sc.start) / sc.dur);
  if (sc.render) sc.render(p, t - sc.start, $('.scene.on'));

  // 光标
  const cur = cursorEl();
  if (sc.cursor) {
    const pos = cursorPos(sc.cursor, p);
    if (pos) {
      cur.style.opacity = seg(p, 0, .04) * (1 - seg(p, .97, 1));
      cur.style.transform = `translate(${pos.x - 8}px, ${pos.y - 4}px)`;
    }
  } else {
    cur.style.opacity = 0;
  }
  // 点击涟漪
  const rip = $('.ripple', cur);
  if (sc.clicks) {
    let best = 99;
    sc.clicks.forEach(cp => { const d = (p - cp) * sc.dur; if (d >= 0 && d < .42) best = d; });
    if (best < 99) {
      const k = best / .42;
      rip.style.opacity = (1 - k) * .85;
      rip.style.transform = `scale(${1 + k * 4.6})`;
    } else {
      rip.style.opacity = 0;
    }
  } else {
    rip.style.opacity = 0;
  }

  // 字幕
  const cap = captionEl(), txt = captionText();
  let cue = null, ci = -1;
  if (window.CUES) {
    for (let i = 0; i < window.CUES.length; i++) {
      const c = window.CUES[i];
      if (t >= c.s && t < c.e) { cue = c; ci = i; break; }
    }
  }
  if (cue) {
    if (ci !== lastCue) {
      txt.innerHTML = cue.t.replace(/\n/g, '<br>');
      lastCue = ci;
    }
    cap.style.opacity = 1;
  } else {
    cap.style.opacity = 0;
  }
}

window.DEMO = { seek, duration: DURATION, scenes: S };
window.READY = true;
