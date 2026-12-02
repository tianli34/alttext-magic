/**
 * File: app/routes/changelog.tsx
 * Purpose: 公开的计费修复说明页（/changelog），供 Shopify App Store 审核方
 *          在无登录态下直接查阅本次针对 1.2.2 / 1.2.3 的整改内容。
 *
 * 说明: 与 /privacy 一致，本路由为「非 Embedded」独立页面，不引入 App Bridge /
 *       Polaris / shopify.server，确保顶层直接访问返回 200。
 *       本页同时用作审核反馈的 Proof of resolution 链接，改动文案时请保持
 *       「问题 → 根因 → 改动 → 验证路径」四段结构可读。
 */
import type { MetaFunction } from "react-router";

const APP_NAME = "AltText Magic";
const EFFECTIVE_DATE = "December 2, 2026";
const CONTACT_EMAIL = "409854721@qq.com";
const PLAN_SELECTION_TEMPLATE =
  "https://admin.shopify.com/store/{store_handle}/charges/alttext-magic/pricing_plans";

/** 页面内导航锚点 */
const SECTIONS = [
  { id: "summary", label: "1. Summary" },
  { id: "root-cause", label: "2. Root cause" },
  { id: "what-changed", label: "3. What changed" },
  { id: "how-it-works", label: "4. How plan changes work now" },
  { id: "verify", label: "5. How to verify" },
  { id: "plans", label: "6. Plans and billing records" },
  { id: "contact", label: "7. Contact" },
];

/** 改动对照表的一行 */
interface ChangeRow {
  area: string;
  before: string;
  after: string;
}

const CHANGES: ChangeRow[] = [
  {
    area: "Subscription creation",
    before:
      "The app created subscriptions programmatically with the Billing API (appSubscriptionCreate) and redirected to a confirmationUrl.",
    after:
      "The app no longer creates subscriptions. Plans are Shopify App Pricing plans; Shopify creates the subscription when the merchant approves it on its hosted page.",
  },
  {
    area: "Upgrade, downgrade and billing interval",
    before:
      "Three separate code paths mutated local plan state, then attempted to obtain a charge approval.",
    after:
      "A single entry point: the merchant is sent to Shopify's hosted plan selection page, where upgrade, downgrade and monthly/annual switching are all handled by Shopify.",
  },
  {
    area: "Navigation to the approval page",
    before:
      "An awaited fetch resolved first, then window.open(url, '_top') was called. The user activation had already expired, so the browser blocked the top-level navigation as a popup.",
    after:
      "The plan selection URL is produced server-side and rendered as a plain link with target=\"_top\". Navigation starts on the click itself, so it can never be blocked as a popup.",
  },
  {
    area: "One-time credit packs (overage)",
    before:
      "An overage pack could be purchased with appPurchaseOneTimeCreate alongside the subscription.",
    after:
      "Removed entirely, including its route, database records and UI. All charges now come from the App Pricing subscription only.",
  },
  {
    area: "Current plan after returning",
    before:
      "Local plan state was written before Shopify confirmed the charge, which could diverge from the real contract.",
    after:
      "After the merchant returns, the app reads the active subscription from the Partner API and reconciles plan, interval, billing period and credits against it.",
  },
];

export const meta: MetaFunction = () => [
  { title: `Billing & plan changes — ${APP_NAME}` },
  {
    name: "description",
    content:
      "Resolution notes for the Shopify App Store review items 1.2.2 and 1.2.3: how plan upgrades, downgrades and subscription approvals work in AltText Magic.",
  },
  // 面向审核方的说明页，不需要被搜索引擎收录
  { name: "robots", content: "noindex,nofollow" },
];

export default function ChangelogPage() {
  return (
    <main className="cl-shell">
      <style>{CSS}</style>

      <header className="cl-header">
        <p className="cl-brand">{APP_NAME}</p>
        <h1>Billing &amp; plan changes</h1>
        <p className="cl-meta">
          Resolution notes for review items 1.2.2 and 1.2.3 —{" "}
          <time dateTime="2026-12-02">{EFFECTIVE_DATE}</time>
        </p>
        <p className="cl-lead">
          This page documents how {APP_NAME} handles plan upgrades, downgrades and
          subscription approvals after moving to Shopify App Pricing, and what was fixed
          in response to the two related review items below.
        </p>
      </header>

      <nav className="cl-toc" aria-label="Table of contents">
        <p className="cl-toc-title">Contents</p>
        <ol>
          {SECTIONS.map((section) => (
            <li key={section.id}>
              <a href={`#${section.id}`}>{section.label}</a>
            </li>
          ))}
        </ol>
      </nav>

      <section id="summary">
        <h2>1. Summary</h2>
        <p>Both review items describe the same behaviour, reported on the same build:</p>
        <ul>
          <li>
            <strong>1.2.2</strong> Implement Shopify App Pricing or the Shopify Billing API
            correctly — after reinstalling, selecting the Starter plan returned HTTP 500,
            the store stayed on Free, and the billing page showed &ldquo;Internal server
            error&rdquo;.
          </li>
          <li>
            <strong>1.2.3</strong> Allow pricing plan changes — the same failure prevented
            the merchant from upgrading or downgrading without contacting support.
          </li>
        </ul>
        <p>
          The submitted build still created subscriptions through the Billing API. That
          path is now gone: the app has moved to Shopify App Pricing, where Shopify hosts
          the plan selection page, creates the subscription on approval, and records the
          charge in the merchant&rsquo;s admin. The remaining navigation defect described
          in section 3 was fixed as well.
        </p>
      </section>

      <section id="root-cause">
        <h2>2. Root cause</h2>
        <p>Two independent defects combined into the reported behaviour.</p>
        <ul>
          <li>
            <strong>The charge request itself failed.</strong> The app called{" "}
            <code>appSubscriptionCreate</code> on its own to obtain an approval URL. On a
            reinstalled store that call did not produce a usable approval URL, so the
            request ended in HTTP 500 and no plan change was ever requested from Shopify.
          </li>
          <li>
            <strong>The fallback navigation could not work.</strong> The click handler
            awaited a network request before calling <code>window.open(url, &apos;_top&apos;)</code>.
            By then the browser had expired the user activation, so even a valid URL would
            have been blocked as a popup — the merchant would have seen nothing happen.
          </li>
        </ul>
      </section>

      <section id="what-changed">
        <h2>3. What changed</h2>
        <div className="cl-table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Area</th>
                <th scope="col">Before</th>
                <th scope="col">After</th>
              </tr>
            </thead>
            <tbody>
              {CHANGES.map((row) => (
                <tr key={row.area}>
                  <th scope="row">{row.area}</th>
                  <td>{row.before}</td>
                  <td>{row.after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section id="how-it-works">
        <h2>4. How plan changes work now</h2>
        <ol className="cl-steps">
          <li>
            The merchant opens <strong>Billing</strong> in the app. The page shows the
            current plan and the plans available for purchase.
          </li>
          <li>
            Choosing a plan (upgrade, downgrade, or a different billing interval) opens
            Shopify&rsquo;s hosted plan selection page in the top-level window:
            <br />
            <code>{PLAN_SELECTION_TEMPLATE}</code>
          </li>
          <li>
            The merchant accepts or declines the plan on that page. Shopify creates or
            updates the subscription and writes the charge to the merchant&rsquo;s billing
            history. <strong>The app never creates a charge on its own.</strong>
          </li>
          <li>
            When the merchant returns to the app, the app reads the active subscription
            from the Partner API and reconciles plan, billing interval, current period and
            credits. Scheduled syncs keep the two sides consistent afterwards.
          </li>
          <li>
            After a reinstall the same entry point is available, and approval is requested
            again through Shopify&rsquo;s page — the app holds no assumption that a
            previous subscription still exists.
          </li>
        </ol>
      </section>

      <section id="verify">
        <h2>5. How to verify</h2>
        <ol className="cl-steps">
          <li>Install the app on a development store and open it from the Shopify admin.</li>
          <li>
            Go to <strong>Billing</strong>. The current plan is shown, and every other plan
            has a single action button (Upgrade or Downgrade).
          </li>
          <li>
            Click the action button. The top-level window navigates to Shopify&rsquo;s
            &ldquo;Select a plan&rdquo; page. No error page, no popup block, no extra
            confirmation step inside the app.
          </li>
          <li>
            Approve a plan on that page and return to the app. Billing now shows that plan
            as the current one, and the credit balance reflects it.
          </li>
          <li>
            Repeat for a downgrade, and check the charge history in the Shopify admin. The
            record is created by Shopify, not by the app.
          </li>
        </ol>
      </section>

      <section id="plans">
        <h2>6. Plans and billing records</h2>
        <p>
          Four plans are offered as Shopify App Pricing plans: Free, Starter, Growth and
          Pro. Starter, Growth and Pro are available with monthly and annual billing; Free
          needs no approval. Plans are identified by their handle rather than their display
          name, so renaming a plan in the Partner Dashboard does not break reconciliation.
        </p>
        <div className="cl-table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Plan</th>
                <th scope="col">Monthly</th>
                <th scope="col">Annual (total)</th>
                <th scope="col">Included credits</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Free</th>
                <td>$0</td>
                <td>—</td>
                <td>25 per month</td>
              </tr>
              <tr>
                <th scope="row">Starter</th>
                <td>$4.99</td>
                <td>$41.88</td>
                <td>150 per month / 1,800 per year</td>
              </tr>
              <tr>
                <th scope="row">Growth</th>
                <td>$9.99</td>
                <td>$83.88</td>
                <td>350 per month / 4,200 per year</td>
              </tr>
              <tr>
                <th scope="row">Pro</th>
                <td>$14.99</td>
                <td>$125.88</td>
                <td>800 per month / 9,600 per year</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p>
          Charges appear in the merchant&rsquo;s Shopify admin under{" "}
          <strong>Settings &rarr; Billing</strong>, and for this app under{" "}
          <code>charges/alttext-magic/pricing_plans</code>. There are no one-time charges,
          usage-based charges, or additional purchases outside the subscription.
        </p>
      </section>

      <section id="contact">
        <h2>7. Contact</h2>
        <p>
          Questions about this change or about a specific store:{" "}
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
        </p>
        <p className="cl-signature">
          {APP_NAME} — billing and plan change notes, {EFFECTIVE_DATE}
        </p>
      </section>
    </main>
  );
}

/** 页面样式: 全部内联, 不依赖 Polaris / 外部样式表, 保证独立可访问 */
const CSS = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  .cl-shell {
    --cl-bg: #fbfbfa;
    --cl-fg: #1a1a1a;
    --cl-muted: #5c5f62;
    --cl-line: #e3e3e3;
    --cl-card: #ffffff;
    --cl-accent: #1f5f4b;
    --cl-code-bg: #f1f1ef;
    max-width: 860px;
    margin: 0 auto;
    padding: 64px 24px 96px;
    background: var(--cl-bg);
    color: var(--cl-fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", Roboto,
      "Helvetica Neue", Arial, sans-serif;
    font-size: 16px;
    line-height: 1.7;
    -webkit-font-smoothing: antialiased;
  }
  .cl-header { border-bottom: 1px solid var(--cl-line); padding-bottom: 30px; margin-bottom: 34px; }
  .cl-brand {
    margin: 0 0 10px;
    font-size: 13px;
    font-weight: 600;
    letter-spacing: .14em;
    text-transform: uppercase;
    color: var(--cl-muted);
  }
  .cl-shell h1 {
    margin: 0 0 12px;
    font-size: 38px;
    line-height: 1.15;
    letter-spacing: -.02em;
    font-weight: 650;
  }
  .cl-meta { margin: 0 0 18px; font-size: 14px; color: var(--cl-muted); }
  .cl-lead { margin: 0; font-size: 17px; max-width: 68ch; }
  .cl-toc {
    background: var(--cl-card);
    border: 1px solid var(--cl-line);
    border-radius: 12px;
    padding: 20px 24px;
    margin-bottom: 46px;
  }
  .cl-toc-title {
    margin: 0 0 10px;
    font-size: 12px;
    font-weight: 650;
    letter-spacing: .12em;
    text-transform: uppercase;
    color: var(--cl-muted);
  }
  .cl-toc ol {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 4px 24px;
  }
  .cl-toc a {
    display: block;
    padding: 3px 0;
    font-size: 14px;
    color: var(--cl-accent);
    text-decoration: none;
    border-bottom: 1px solid transparent;
  }
  .cl-toc a:hover { border-bottom-color: currentColor; }
  .cl-shell section { margin-bottom: 44px; scroll-margin-top: 28px; }
  .cl-shell h2 {
    margin: 0 0 14px;
    font-size: 21px;
    line-height: 1.3;
    font-weight: 650;
    letter-spacing: -.01em;
  }
  .cl-shell p { margin: 0 0 14px; max-width: 72ch; }
  .cl-shell ul { margin: 0 0 16px; padding-left: 20px; max-width: 72ch; }
  .cl-shell li { margin: 0 0 8px; }
  .cl-shell li strong, .cl-shell p strong { font-weight: 650; }
  .cl-shell a { color: var(--cl-accent); text-decoration: underline; text-underline-offset: 2px; }
  .cl-shell code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: .88em;
    background: var(--cl-code-bg);
    padding: 1px 5px;
    border-radius: 4px;
    word-break: break-all;
  }
  .cl-steps { margin: 0 0 16px; padding-left: 22px; max-width: 74ch; }
  .cl-steps li { margin: 0 0 12px; }
  .cl-table-wrap {
    overflow-x: auto;
    border: 1px solid var(--cl-line);
    border-radius: 12px;
    background: var(--cl-card);
    margin: 0 0 18px;
  }
  .cl-shell table { border-collapse: collapse; width: 100%; font-size: 14px; }
  .cl-shell th, .cl-shell td {
    text-align: left;
    vertical-align: top;
    padding: 12px 16px;
    border-bottom: 1px solid var(--cl-line);
  }
  .cl-shell thead th {
    font-size: 12px;
    letter-spacing: .08em;
    text-transform: uppercase;
    color: var(--cl-muted);
    font-weight: 650;
    background: var(--cl-code-bg);
    white-space: nowrap;
  }
  .cl-shell tbody th { font-weight: 650; white-space: nowrap; }
  .cl-shell tbody tr:last-child th, .cl-shell tbody tr:last-child td { border-bottom: none; }
  .cl-signature {
    margin-top: 34px;
    padding-top: 20px;
    border-top: 1px solid var(--cl-line);
    font-size: 13px;
    color: var(--cl-muted);
  }
  @media (prefers-color-scheme: dark) {
    .cl-shell {
      --cl-bg: #121212;
      --cl-fg: #f1f1f1;
      --cl-muted: #9a9c9f;
      --cl-line: #2e2e2e;
      --cl-card: #191919;
      --cl-accent: #7fd3b4;
      --cl-code-bg: #242424;
    }
  }
  @media (max-width: 600px) {
    .cl-shell { padding: 40px 18px 72px; font-size: 15px; }
    .cl-shell h1 { font-size: 29px; }
    .cl-lead { font-size: 16px; }
    .cl-toc { padding: 16px 18px; }
    .cl-shell th, .cl-shell td { padding: 10px 12px; }
  }
`;
