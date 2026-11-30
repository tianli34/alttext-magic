/**
 * File: app/routes/privacy.tsx
 * Purpose: 公开的隐私政策页面（/privacy）。
 * 说明: 该路由为「非 Embedded」独立页面, 不引入 App Bridge / Polaris / shopify.server,
 *       以便 Shopify App Store 审核人员与普通访客在无登录态下直接访问（返回 200）。
 *       若修改本页文案, 需同步更新 Partner Dashboard 中的 Privacy policy URL 指向。
 */
import type { MetaFunction } from "react-router";

const EFFECTIVE_DATE = "November 30, 2026";
const CONTACT_EMAIL = "409854721@qq.com";
const APP_NAME = "AltText Magic";

export const meta: MetaFunction = () => [
  { title: `Privacy Policy — ${APP_NAME}` },
  {
    name: "description",
    content: `How ${APP_NAME}, a Shopify app that generates image alt text, collects, uses, stores and deletes merchant data.`,
  },
  { name: "robots", content: "index,follow" },
];

/** 页面内导航锚点 */
const SECTIONS = [
  { id: "who-we-are", label: "1. Who we are" },
  { id: "data-we-collect", label: "2. Data we collect" },
  { id: "data-we-do-not-collect", label: "3. Data we do not collect" },
  { id: "how-we-use", label: "4. How we use data" },
  { id: "ai-processing", label: "5. AI processing and sub-processors" },
  { id: "retention", label: "6. Data retention" },
  { id: "security", label: "7. Security" },
  { id: "your-rights", label: "8. Your rights and deletion requests" },
  { id: "international", label: "9. International transfers" },
  { id: "children", label: "10. Children" },
  { id: "changes", label: "11. Changes to this policy" },
  { id: "contact", label: "12. Contact" },
];

export default function PrivacyPolicyPage() {
  return (
    <main className="pp-shell">
      <style>{CSS}</style>

      <header className="pp-header">
        <p className="pp-brand">{APP_NAME}</p>
        <h1>Privacy Policy</h1>
        <p className="pp-meta">
          Effective date: <time dateTime="2026-11-30">{EFFECTIVE_DATE}</time>
        </p>
        <p className="pp-lead">
          {APP_NAME} is a Shopify app that scans a store&apos;s catalog images and
          generates descriptive alt text for them. This policy explains what data we
          receive from your Shopify store, why we receive it, how long we keep it, and
          how you can have it deleted.
        </p>
      </header>

      <nav className="pp-toc" aria-label="Table of contents">
        <p className="pp-toc-title">Contents</p>
        <ol>
          {SECTIONS.map((section) => (
            <li key={section.id}>
              <a href={`#${section.id}`}>{section.label}</a>
            </li>
          ))}
        </ol>
      </nav>

      <section id="who-we-are">
        <h2>1. Who we are</h2>
        <p>
          {APP_NAME} (&quot;we&quot;, &quot;us&quot;, &quot;our&quot;) is an
          independently operated application distributed through the Shopify App Store.
          We act as a data processor for the store data described below, and as a data
          controller for our own account, billing and operational records. The merchant
          who installs the app is the controller of the store data that originates in
          their Shopify store.
        </p>
        <p>
          This policy applies to the {APP_NAME} application, its embedded admin interface,
          its background processing workers, and this website.
        </p>
      </section>

      <section id="data-we-collect">
        <h2>2. Data we collect</h2>

        <h3>2.1 Store and account information</h3>
        <ul>
          <li>Myshopify domain (for example <code>your-store.myshopify.com</code>)</li>
          <li>Store time zone and locale settings returned by the Shopify Admin API</li>
          <li>Installed and uninstalled timestamps</li>
          <li>Granted access scopes and the app&apos;s own settings (scan scope flags, plan code)</li>
          <li>
            The Shopify Admin API access token issued when the app is installed. It is
            stored encrypted (AES-GCM, with a per-record nonce and authentication tag) and
            is never displayed back to you in plain text.
          </li>
        </ul>

        <h3>2.2 Catalog content</h3>
        <p>
          To generate alt text we read catalog resources you have authorized through the
          app&apos;s access scopes, and store a working copy of the minimum fields needed to
          do the job:
        </p>
        <ul>
          <li>Product identifiers, titles and handles</li>
          <li>Product media identifiers and image URLs</li>
          <li>Collection identifiers, titles and image URLs</li>
          <li>Article/blog identifiers, titles and image URLs (online store content)</li>
          <li>Files (images) identifiers and URLs from the Shopify Files area</li>
          <li>
            Technical image fingerprints derived from image bytes, used only to detect
            images that have already been processed so we do not spend your credits twice
          </li>
        </ul>

        <h3>2.3 Generated output and write-back status</h3>
        <ul>
          <li>Candidate and draft alt text generated for each image</li>
          <li>Which candidate you accepted, and whether it was written back to Shopify</li>
          <li>Image usage classification (for example decorative or already-described images)</li>
        </ul>

        <h3>2.4 Usage, billing and audit records</h3>
        <ul>
          <li>Scan, generation and write-back job records and their status</li>
          <li>
            Credit balances, reservations, ledger entries, subscription and one-time
            purchase records processed through Shopify&apos;s Billing API
          </li>
          <li>
            Audit entries recording app-initiated changes (what was changed, when, by which
            job)
          </li>
          <li>
            Operational logs, including IP address, request path, timestamps, and error
            details, used for security, debugging and abuse prevention
          </li>
        </ul>

        <h3>2.5 Direct communications</h3>
        <p>
          If you email us for support, we receive your email address and whatever you
          choose to include in the message.
        </p>
      </section>

      <section id="data-we-do-not-collect">
        <h2>3. Data we do not collect</h2>
        <p>
          The app requests only the following Shopify access scopes:{" "}
          <code>read_products</code>, <code>write_products</code>, <code>read_files</code>,{" "}
          <code>write_files</code>, <code>read_content</code>, <code>write_content</code>.
        </p>
        <p>Accordingly, we do not request or store:</p>
        <ul>
          <li>
            Customer personal data — no customer names, email addresses, phone numbers,
            shipping or billing addresses, or customer account identifiers
          </li>
          <li>Order, transaction, payment or refund data</li>
          <li>Discount, marketing, or analytics data about your shoppers</li>
          <li>Payment card details (billing is handled entirely by Shopify)</li>
        </ul>
        <p>
          We do not sell personal data, and we do not use store or catalog data for
          advertising, profiling, or training our own models.
        </p>
      </section>

      <section id="how-we-use">
        <h2>4. How we use data</h2>
        <ul>
          <li>
            <strong>Provide the service:</strong> scan catalog images, analyze them, generate
            alt text candidates, and write approved alt text back to your Shopify store
          </li>
          <li>
            <strong>Operate and bill:</strong> track credit consumption, manage
            subscriptions and one-time credit packs through the Shopify Billing API
          </li>
          <li>
            <strong>Keep the service reliable:</strong> process webhooks, retry failed jobs,
            prevent duplicate charges, detect and prevent abuse
          </li>
          <li>
            <strong>Support you:</strong> answer your questions and diagnose problems you
            report
          </li>
          <li>
            <strong>Comply with law:</strong> meet legal, tax and accounting obligations,
            and respond to valid legal requests
          </li>
        </ul>
        <p>
          We rely on the performance of our contract with you as the legal basis for
          processing store data, on our legitimate interests for security and abuse
          prevention, and on legal obligation for record-keeping.
        </p>
      </section>

      <section id="ai-processing">
        <h2>5. AI processing and sub-processors</h2>
        <p>
          Alt text is generated by large multimodal AI models. To do that, the app sends the
          relevant image and a small amount of accompanying context — typically the product,
          collection or article title, and the image&apos;s position in the gallery — to the
          model provider. Depending on which provider is used for a given request:
        </p>
        <ul>
          <li>
            <strong>Google (Gemini API):</strong> the image is downloaded by our worker and
            sent to the provider as base64-encoded image data, together with the text prompt
          </li>
          <li>
            <strong>OpenAI (Responses API):</strong> the image is referenced by its Shopify
            CDN URL, together with the text prompt
          </li>
        </ul>
        <p>
          No customer or order data is included in these requests, because the app never
          reads it. Image content and prompts are used solely to produce the alt text
          returned to us; they are handled under the provider&apos;s API terms and are not
          used by us to train models.
        </p>
        <p>Other service providers that process data on our behalf:</p>
        <ul>
          <li>
            <strong>Railway</strong> — application and worker hosting
          </li>
          <li>
            <strong>PostgreSQL and Redis hosting</strong> — primary datastore and job queue,
            provisioned as part of our hosting environment
          </li>
        </ul>
        <p>
          These providers are bound to process data only on our instructions. We may also
          disclose data where required by law, or to protect our rights in the event of a
          dispute or security incident.
        </p>
      </section>

      <section id="retention">
        <h2>6. Data retention</h2>
        <p>
          We keep data only as long as it is needed for the purposes above. Concretely, the
          app runs scheduled cleanup jobs with these retention periods:
        </p>
        <ul>
          <li>
            <strong>7 days</strong> — temporary scan staging data, webhook event records, and
            failed job attempts
          </li>
          <li>
            <strong>90 days</strong> — audit log entries recording changes made to your store
          </li>
          <li>
            <strong>While the app is installed</strong> — store settings, catalog working
            copies, generated alt text history, credit and billing ledgers. Records required
            for tax and accounting may be kept longer where the law requires it.
          </li>
          <li>
            <strong>After uninstall</strong> — we stop all processing, and your store&apos;s
            data is deleted when Shopify sends the mandatory <code>shop/redact</code>{" "}
            compliance request, or earlier on your direct request. Encrypted access tokens
            become unusable immediately on uninstall and are removed with the rest of the
            store record.
          </li>
        </ul>
      </section>

      <section id="security">
        <h2>7. Security</h2>
        <ul>
          <li>All traffic to and from the app uses HTTPS</li>
          <li>
            Shopify access tokens are encrypted at rest with AES-GCM, using per-record
            nonces and authentication tags
          </li>
          <li>
            Webhook payloads are verified with Shopify&apos;s HMAC signature before any
            processing
          </li>
          <li>
            Every admin request is authenticated against the shop session, and access to
            data is scoped per store
          </li>
          <li>Database access is restricted to the app and worker runtime</li>
        </ul>
        <p>
          No system is perfectly secure, but we design for least privilege and we will
          notify affected merchants without undue delay if we become aware of a breach that
          affects their data.
        </p>
      </section>

      <section id="your-rights">
        <h2>8. Your rights and deletion requests</h2>
        <p>
          As a merchant, you can ask us to access, correct, export, or delete the data we
          hold about your store, and you can object to or restrict certain processing. To
          make a request, email{" "}
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> from an address associated
          with the store, or from the store owner&apos;s account. We respond within 30 days.
        </p>
        <p>
          You can also exercise these rights directly through Shopify: uninstalling the app
          stops processing immediately, and Shopify transmits the mandatory{" "}
          <code>customers/data_request</code>, <code>customers/redact</code> and{" "}
          <code>shop/redact</code> compliance webhooks to us. We honor them automatically —
          redaction requests trigger permanent deletion of the corresponding store data.
        </p>
        <p>
          If you are a shopper and want to exercise rights over data held by a store, please
          contact that store directly. We do not hold shopper personal data; if a store sends
          us a shopper request, we act only as its processor and confirm back that we hold no
          such data.
        </p>
        <p>
          You may also lodge a complaint with your local data protection authority. Because
          we handle no customer personal data, we are not enrolled in the Shopify Protected
          Customer Data program.
        </p>
      </section>

      <section id="international">
        <h2>9. International transfers</h2>
        <p>
          Our hosting and AI providers may process data in countries other than yours,
          including the United States. Where data leaves the European Economic Area, the
          United Kingdom or Switzerland, we rely on appropriate safeguards such as Standard
          Contractual Clauses in our agreements with those providers.
        </p>
      </section>

      <section id="children">
        <h2>10. Children</h2>
        <p>
          The app is a business tool for Shopify merchants and is not directed to children.
          We do not knowingly collect data from children.
        </p>
      </section>

      <section id="changes">
        <h2>11. Changes to this policy</h2>
        <p>
          We may update this policy as the app evolves. The effective date at the top of this
          page always reflects the current version. If a change materially affects how we
          handle your data, we will announce it in the app&apos;s admin interface before it
          takes effect.
        </p>
      </section>

      <section id="contact">
        <h2>12. Contact</h2>
        <p>
          Questions about this policy or about your data:{" "}
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
        </p>
        <p className="pp-signature">
          {APP_NAME} — Privacy Policy, effective {EFFECTIVE_DATE}
        </p>
      </section>
    </main>
  );
}

/** 页面样式: 全部内联在组件内, 不依赖 Polaris / 外部样式表, 保证独立可访问 */
const CSS = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  .pp-shell {
    --pp-bg: #fbfbfa;
    --pp-fg: #1a1a1a;
    --pp-muted: #5c5f62;
    --pp-line: #e3e3e3;
    --pp-card: #ffffff;
    --pp-accent: #1f5f4b;
    --pp-code-bg: #f1f1ef;
    max-width: 820px;
    margin: 0 auto;
    padding: 64px 24px 96px;
    background: var(--pp-bg);
    color: var(--pp-fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", Roboto,
      "Helvetica Neue", Arial, sans-serif;
    font-size: 16px;
    line-height: 1.7;
    -webkit-font-smoothing: antialiased;
  }
  .pp-header { border-bottom: 1px solid var(--pp-line); padding-bottom: 30px; margin-bottom: 34px; }
  .pp-brand {
    margin: 0 0 10px;
    font-size: 13px;
    font-weight: 600;
    letter-spacing: .14em;
    text-transform: uppercase;
    color: var(--pp-muted);
  }
  .pp-shell h1 {
    margin: 0 0 12px;
    font-size: 40px;
    line-height: 1.15;
    letter-spacing: -.02em;
    font-weight: 650;
  }
  .pp-meta { margin: 0 0 18px; font-size: 14px; color: var(--pp-muted); }
  .pp-lead { margin: 0; font-size: 17px; color: var(--pp-fg); max-width: 68ch; }
  .pp-toc {
    background: var(--pp-card);
    border: 1px solid var(--pp-line);
    border-radius: 12px;
    padding: 20px 24px;
    margin-bottom: 46px;
  }
  .pp-toc-title {
    margin: 0 0 10px;
    font-size: 12px;
    font-weight: 650;
    letter-spacing: .12em;
    text-transform: uppercase;
    color: var(--pp-muted);
  }
  .pp-toc ol {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
    gap: 4px 24px;
  }
  .pp-toc a {
    display: block;
    padding: 3px 0;
    font-size: 14px;
    color: var(--pp-accent);
    text-decoration: none;
    border-bottom: 1px solid transparent;
  }
  .pp-toc a:hover { border-bottom-color: currentColor; }
  .pp-shell section { margin-bottom: 42px; scroll-margin-top: 28px; }
  .pp-shell h2 {
    margin: 0 0 14px;
    font-size: 21px;
    line-height: 1.3;
    font-weight: 650;
    letter-spacing: -.01em;
  }
  .pp-shell h3 {
    margin: 26px 0 8px;
    font-size: 16px;
    font-weight: 650;
  }
  .pp-shell p { margin: 0 0 14px; max-width: 72ch; }
  .pp-shell ul { margin: 0 0 16px; padding-left: 20px; max-width: 72ch; }
  .pp-shell li { margin: 0 0 7px; }
  .pp-shell li strong { font-weight: 650; }
  .pp-shell a { color: var(--pp-accent); text-decoration: underline; text-underline-offset: 2px; }
  .pp-shell code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: .88em;
    background: var(--pp-code-bg);
    padding: 1px 5px;
    border-radius: 4px;
  }
  .pp-signature {
    margin-top: 34px;
    padding-top: 20px;
    border-top: 1px solid var(--pp-line);
    font-size: 13px;
    color: var(--pp-muted);
  }
  @media (prefers-color-scheme: dark) {
    .pp-shell {
      --pp-bg: #121212;
      --pp-fg: #f1f1f1;
      --pp-muted: #9a9c9f;
      --pp-line: #2e2e2e;
      --pp-card: #191919;
      --pp-accent: #7fd3b4;
      --pp-code-bg: #242424;
    }
    .pp-toc { box-shadow: none; }
  }
  @media (max-width: 600px) {
    .pp-shell { padding: 40px 18px 72px; font-size: 15px; }
    .pp-shell h1 { font-size: 30px; }
    .pp-lead { font-size: 16px; }
    .pp-toc { padding: 16px 18px; }
  }
`;
