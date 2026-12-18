/**
 * File: app/i18n/messages/en.ts
 * Purpose: 英文界面字典（默认语言，缺项时的回退语言）；所有 key 由简体中文源字典的 MessageKey 约束。
 */
import type { MessageKey } from "./zh-CN";

export const en = {
  /* ---------------- 导航 ---------------- */
  "nav.dashboard": "Dashboard",
  "nav.candidates": "Candidates",
  "nav.history": "Writeback history",
  "nav.billing": "Billing & credits",
  "nav.settings": "Settings",
  "nav.aiStats": "AI usage statistics",
  "nav.faq": "FAQ",
  "nav.support": "Contact support",
  "nav.docs": "User guide",

  /* ---------------- 通用 ---------------- */
  "common.retry": "Retry",
  "common.cancel": "Cancel",
  "common.confirm": "Confirm",
  "common.save": "Save",
  "common.saving": "Saving…",
  "common.loading": "Loading…",
  "common.loadingDots": "Loading...",
  "common.close": "Close",
  "common.collapse": "Collapse",
  "common.empty": "No data",
  "common.previousPage": "Previous page",
  "common.nextPage": "Next page",
  "common.networkError": "Network error. Please try again later.",
  "common.loadFailed": "Failed to load. Refresh the page and try again.",
  "common.loadMoreFailed": "Failed to load more.",
  "common.operationFailed": "Action failed. Please try again.",
  "common.none": "(none)",
  "common.noData": "No data",
  "common.unnamedResource": "Unnamed resource",
  "common.listSeparator": ", ",

  /* ---------------- 仪表盘 ---------------- */
  "dashboard.title": "Dashboard",
  "dashboard.loading": "Loading dashboard data…",
  "dashboard.scan": "Scan",
  "dashboard.startingScan": "Starting scan…",
  "dashboard.scanningButton": "Scanning…",
  "dashboard.quickProcess": "Auto-fill alt text",
  "dashboard.quickProcessA11y":
    "Automatically generate and write back alt text for images that need generation or writeback",
  "dashboard.nothingToProcess":
    "There are no images waiting for generation or writeback.",
  "dashboard.quickProcessFailed":
    "Could not auto-fill alt text. Please try again later.",
  "dashboard.lastFullScan": "Last full scan",
  "dashboard.firstScanTitle": "First scan",
  "dashboard.getStarted": "Get started",
  "dashboard.needNoticeAck":
    "Please review and confirm the first-scan notice first.",
  "dashboard.goConfirm": "Review notice",
  /* 首页头部（Hero）：品牌行 + 动态状态标题 + 信息胶囊 */
  "dashboard.hero.brand": "AltText Magic",
  "dashboard.hero.headlineIdle":
    "Let AI write your image alt text and send it straight to your store—no copying and pasting one image at a time.",
  "dashboard.hero.headlineScanning":
    "Scanning your store's images. Statistics update in real time.",
  "dashboard.hero.totalChip": "Total images: {count}",
  "dashboard.status.scanning": "Scan in progress",
  /* 加载失败卡片 */
  "dashboard.errorTitle": "Failed to load dashboard",

  /* ---------------- 仪表盘：图片状态环形图 ---------------- */
  "pie.title": "Image status",
  "pie.empty":
    "No statistics yet. Complete your first scan to see the dashboard.",
  "pie.total": "Total",
  "pie.ariaLabel": "Image status chart: {summary}. {total} images total.",
  "pie.sliceTitle": "{label}: {count} images ({percent}%)",
  "pie.legendValue": "{count} ({percent}%)",
  "pie.status.missingAlt": "Missing alt text",
  "pie.status.hasAlt": "Has alt text",
  "pie.status.decorative": "Decorative (skipped)",
  /* 扫描进行中：只展示「缺 Alt 数 / 图片总数」进度 */
  "pie.scan.fraction": "{missing} / {total}",
  "pie.scan.percent": "{percent}%",
  "pie.scan.ariaLabel":
    "Scanning: {missing} images without alt text out of {total} ({percent}%).",
  "pie.scan.collectingA11y": "Scanning: still collecting the image list.",
  "pie.scan.liveHint":
    "Scanning: the three status groups update as images are processed.",
  /* 扫描中且尚无实时统计：刻度环占位，不显示上一次的数据 */
  "pie.scan.placeholderTitle": "Scanning…",
  "pie.scan.placeholderHint": "Waiting for statistics across four groups",
  "pie.scan.placeholderSideHint":
    "Updates automatically when the first statistics arrive",

  /* ---------------- 仪表盘：额度摘要 ---------------- */
  "quota.current": "Credits remaining",
  "quota.meterCaption": "Included credits this period: {remaining} / {granted}",
  "quota.details": "Billing details",

  /* ---------------- 仪表盘：增量扫描反馈 ---------------- */
  "incremental.title": "Automatic incremental scanning",
  "incremental.phase.synced": "Synced",
  "incremental.phase.syncing": "Syncing",
  "incremental.phase.partialFailed": "Partially failed",
  "incremental.phase.idle": "Active",
  "incremental.updatedAt": "Last updated {time}",
  "incremental.subline.syncing":
    "Results will appear here when the sync is complete.",
  "incremental.subline.idle":
    "Results will appear here when product or collection images in your store change.",
  "incremental.expand": "View details",
  "incremental.showingRecent": "Showing the latest {count} entries",
  "incremental.chip.noChange": "{count} checks with no image changes",
  "incremental.chip.failed": "{count} incomplete",
  "incremental.sentence.syncedPrefix": "Synced in the past {hours} hours:",
  "incremental.sentence.productCount": "{count} products",
  "incremental.sentence.collectionCount": "{count} collections",
  "incremental.sentence.join": ", ",
  "incremental.sentence.syncedSuffixNew": " — found {count} new images.",
  "incremental.sentence.syncedSuffixNone": " — no new images found.",
  "incremental.sentence.syncingMore":
    "More updates currently in progress: {count}.",
  "incremental.sentence.syncing": "Currently syncing updates ({count})…",
  "incremental.sentence.noChange":
    "Update checks in the past {hours} hours: {count}. No image changes found.",
  "incremental.sentence.failed":
    "Automatic retries are underway. Incomplete sync attempts from the past {hours} hours: {count}.",
  "incremental.sentence.empty": "No incremental activity yet",
  "incremental.outcome.added": "+{count} new images",
  "incremental.outcome.synced": "Synced; no new images",
  "incremental.outcome.noChange": "No image changes",
  "incremental.outcome.failed": "Sync failed; will retry",
  "incremental.outcome.processing": "Waiting to sync",
  "incremental.resource.product": "Product",
  "incremental.resource.collection": "Collection",
  "incremental.resourceUpdate.product": "Product updated",
  "incremental.resourceUpdate.collection": "Collection updated",

  /* ---------------- 写回历史 ---------------- */
  "history.title": "Writeback history",
  "history.filter": "Filter",
  "history.filter.imageType": "Image type",
  "history.filter.allTypes": "All types",
  "history.type.product": "Product",
  "history.type.file": "File",
  "history.type.collection": "Collection",
  "history.type.article": "Article",
  "history.filter.summary":
    "Showing the last 90 days of writeback history. Records: {count}",
  "history.records": "Records",
  "history.loading": "Loading writeback history...",
  "history.empty.title": "No writeback records yet",
  "history.empty.hint":
    "Your history will appear here after the first writeback.",
  "history.table.thumbnail": "Thumbnail",
  "history.table.position": "Image position",
  "history.table.type": "Image type",
  "history.table.oldAlt": "Previous alt text",
  "history.table.newAlt": "New alt text",
  "history.table.model": "AI model",
  "history.table.writtenAt": "Written at",
  "history.usage.none": "No associated usage location",
  "history.usage.withPosition": "{title} · position {position}",
  "history.loadFailed": "Failed to load history",
  "history.loadFailedWithStatus": "Failed to load history ({status})",
  "history.noImage": "No image",

  /* ---------------- 候选列表 ---------------- */
  "candidates.title": "Candidates",
  "candidates.filter.groupAll": "All groups",
  "candidates.filter.groupAria": "Filter candidates by group",
  "candidates.filter.statusAria": "Filter candidates by status",
  "candidates.group.PRODUCT_MEDIA": "Products",
  "candidates.group.FILES": "Files",
  "candidates.group.COLLECTION": "Collections",
  "candidates.group.ARTICLE": "Articles",
  "candidates.statusFilter.all": "All",
  "candidates.statusFilter.PENDING": "Needs alt text",
  "candidates.statusFilter.HAS_ALT": "Has alt text",
  "candidates.statusFilter.DECORATIVE_SKIPPED": "Decorative",
  "candidates.status.INITIAL": "Not processed",
  "candidates.status.PENDING": "Needs alt text",
  "candidates.status.HAS_ALT": "Has alt text",
  "candidates.status.DECORATIVE_SKIPPED": "Decorative (skipped)",
  "candidates.status.GENERATION_FAILED_RETRYABLE":
    "Generation failed (retryable)",
  "candidates.status.GENERATED": "Generated",
  "candidates.status.GENERATING": "Generating",
  "candidates.status.WRITEBACK_FAILED_RETRYABLE":
    "Writeback failed (retryable)",
  "candidates.status.WRITEBACK_FAILED_PERMANENT":
    "Writeback failed (reauthorization required)",
  "candidates.status.WRITTEN": "Written back",
  "candidates.status.RESOLVED": "Resolved",
  "candidates.status.NOT_FOUND": "Resource no longer exists",
  "candidates.status.SKIPPED_ALREADY_FILLED": "Already has alt text (skipped)",
  "candidates.loading": "Loading candidate images…",
  "candidates.empty.title": "No candidate images",
  "candidates.empty.hint":
    "There are no images to process with the current filters.",
  "candidates.noImage": "No image",
  "candidates.bulk.selectAll": "Select all",
  "candidates.bulk.deselectAll": "Deselect all",
  "candidates.bulk.selectedCount": "{count} selected",
  "candidates.action.withCount": "{label} ({count})",
  "candidates.action.generateAndWriteback": "Generate and write back",
  "candidates.action.retryWriteback": "Retry writeback",
  "candidates.action.generateAlt": "Generate alt text",
  "candidates.row.position": "Image {position} of {count}",
  "candidates.row.usagePosition": "Image {position}",
  "candidates.row.positionUnknown": "Position unknown",
  "candidates.row.totalUsages": "Total usages: {count}",
  "candidates.row.draftCreatedAt": "Generated {time}",
  "candidates.row.moreUsages": "and {count} more locations",
  "candidates.row.viewImpact": "View impact",
  "candidates.row.selectAria": "Select {title}",
  "candidates.row.draftExpired":
    "Generation draft expired (over 30 days old). Scan again before generating.",
  "candidates.decorative.confirmPrompt": "Confirm?",
  "candidates.decorative.processing": "Processing…",
  "candidates.decorative.mark": "Mark as decorative",
  "candidates.decorative.unmark": "Remove decorative mark",
  "candidates.usage.loading": "Loading impact…",
  "candidates.usage.empty": "No impact details to display.",
  "candidates.usage.loadFailed": "Failed to load impact details",
  "candidates.usage.type.PRODUCT": "Product",
  "candidates.usage.type.FILE": "File",
  "candidates.usage.type.FILES": "Files",
  "candidates.usage.type.COLLECTION": "Collection",
  "candidates.usage.type.ARTICLE": "Article",
  "candidates.loadingMore": "Loading more…",

  /* ---------------- 生成流程：公共 ---------------- */
  "flow.connected": "Connected",
  "flow.connecting": "Connecting…",
  "flow.progressCount": "Completed {done} / {total}",

  /* ---------------- 生成流程：启动 / 准备弹窗 ---------------- */
  "flow.starting.title": "Starting generation…",
  "flow.starting.hint": "Preparing your generation task. Please wait.",
  "flow.quickProcess.title": "Auto-fill alt text",
  "flow.quickProcess.counting": "Counting images to process…",

  /* ---------------- 生成流程：确认弹窗 ---------------- */
  "flow.confirm.generateHeading": "Confirm alt text generation",
  "flow.confirm.writebackHeading": "Confirm writeback retry",
  "flow.confirm.writebackOnlyBody":
    "About to retry writeback for generated images (selected: **{count}**). No credits will be used.",
  "flow.confirm.generateBody":
    "Generate alt text for the selected images (**{count}**)? Estimated cost: **{count}** credits.",
  "flow.confirm.extraWriteback":
    "Previously generated images will also be retried for writeback (**{count}** selected), at no extra credit cost.",
  "flow.confirm.checkingQuota": "Checking credits…",
  "flow.confirm.currentQuota": "Credits available: **{remaining}**",
  "flow.confirm.insufficientHeading": "Not enough credits",
  "flow.confirm.insufficientBody":
    "Your current balance is **{remaining}**. You need more credits to generate alt text for the **{count}** selected images.",
  "flow.confirm.upgrade": "Upgrade plan",
  "flow.confirm.upgradeHint":
    "Upgrade to a higher-tier plan to increase your available credits right away.",
  "flow.confirm.actionGenerate": "Generate",
  "flow.confirm.actionRetryWriteback": "Retry writeback",

  /* ---------------- 生成流程：生成进度 ---------------- */
  "flow.generating.title": "Generating alt text…",
  "flow.generating.failed": "Images that failed to generate: {count}",
  "flow.generating.skipped":
    "Images skipped because alt text already exists: {count}",
  "flow.generating.hint":
    "AI is generating alt text for each image. Please keep this page open.",

  /* ---------------- 生成流程：写回进度 ---------------- */
  "flow.writeback.title": "Writing alt text back automatically…",
  "flow.writeback.alignedBadge": "✓ Counts aligned",
  "flow.writeback.success": "Images written back successfully: {count}",
  "flow.writeback.failed": "Images with writeback failures: {count}",
  "flow.writeback.skipped":
    "Images skipped because alt text already exists: {count}",
  "flow.writeback.hint":
    "Writing generated alt text back to Shopify. Please keep this page open.",

  /* ---------------- 生成流程：完成汇总 ---------------- */
  "flow.summary.generationDone": "Generation complete!",
  "flow.summary.writebackDone": "Writeback complete!",
  "flow.summary.generationEnded": "Generation ended",
  "flow.summary.writebackEnded": "Writeback ended",
  "flow.summary.generationResult": "Generation results",
  "flow.summary.countAlignedBadge": "✓ Counts aligned",
  "flow.summary.stat.succeeded": "Succeeded",
  "flow.summary.stat.skipped": "Skipped (alt text already exists)",
  "flow.summary.stat.failed": "Failed",
  "flow.summary.stat.writebackSuccess": "Written back",
  "flow.summary.stat.writebackFailed": "Writeback failed",
  "flow.summary.countUnknown":
    "Generation counts could not be retrieved ({placeholder}). Refer to the Candidates and Writeback history pages.",
  "flow.summary.writebackResult": "Automatic writeback results",
  "flow.summary.writebackNotStarted":
    "Automatic writeback could not start ({error}). Your generated drafts are saved; you can retry generation or view the history later.",
  "flow.summary.noWritebackNeeded":
    "Nothing was generated successfully, so no writeback was needed.",
  "flow.summary.retryHint":
    "Return to Candidates to select and regenerate images that failed.",
  "flow.summary.historyHint":
    "See Writeback history for details about failed writebacks.",
  "flow.summary.backToCandidates": "Back to candidates",
  "flow.summary.viewHistory": "View writeback history",

  /* ---------------- 生成流程：请求错误 ---------------- */
  "flow.preflightFailed": "Credit check failed",
  "flow.nothingToProcess": "There are no images to process.",
  "flow.startFailed": "Failed to start generation",
  "flow.startFailedWithStatus": "Failed to start generation ({status})",

  /* ---------------- 帮助与隐私 ---------------- */
  "help.title": "Help",
  "help.description":
    "The Help Center is coming soon. Usage instructions, FAQs, and support links will be added here.",
  "help.privacyPolicy": "Privacy policy",

  /* ---------------- 设置 ---------------- */
  "settings.title": "Settings",
  "settings.loading": "Loading settings…",
  "settings.loadFailed": "Failed to load",
  "settings.requestFailed": "Request failed ({status})",
  "settings.saveFailed": "Save failed ({status})",
  "settings.scanScope": "Scan scope",
  "settings.scanScope.desc":
    "Choose which image types to scan in your store. Save your changes to apply them; no rescan is needed.",
  "settings.scopeSelected": "Selected {enabled}/{total}",
  "settings.scope.PRODUCT_MEDIA": "Product media",
  "settings.scope.FILES": "Images in Files",
  "settings.scope.COLLECTION_IMAGE": "Collection cover images",
  "settings.scope.ARTICLE_IMAGE": "Article cover images",
  "settings.scopeDesc.PRODUCT_MEDIA": "All images and media on product pages",
  "settings.scopeDesc.FILES":
    "General assets and marketing images uploaded to your store's Files",
  "settings.scopeDesc.COLLECTION_IMAGE": "Collection banners and cover images",
  "settings.scopeDesc.ARTICLE_IMAGE": "Blog article cover images",
  "settings.unsaved": "You have unsaved changes",
  "settings.scopeUpdated": "Scan scope updated",
  "settings.currentPlan": "Current plan",
  "settings.planLabel": "Plan:",
  "settings.monthlyQuotaLabel": "Monthly credits:",
  "settings.monthlyQuotaValue": "{count} credits",
  "settings.incrementalLabel": "Incremental scan:",
  "settings.enabled": "Enabled",
  "settings.disabled": "Not enabled",
  "settings.upgrade": "Upgrade plan →",
  "settings.help": "Help & support",
  "settings.help.faq": "Frequently asked questions (FAQ)",
  "settings.help.contact": "Contact us",
  "settings.help.docs": "User guide",

  /* ---------------- 计费：页面骨架 ---------------- */
  "billing.title": "Billing & credits",
  "billing.loadingSection": "Loading",
  "billing.loading": "Loading billing information…",
  "billing.loadFailedSection": "Failed to load",
  "billing.emptySection": "No data",
  "billing.empty":
    "No billing information is available. Please try again later.",
  "billing.syncHint": "Syncing the plan you selected in Shopify…",
  "billing.selectPlan": "Choose a plan",
  "billing.selectPlan.desc":
    "Plans are managed by Shopify. Select a plan below to open Shopify's plan page and confirm your choice. When you return, this page will automatically sync your latest subscription status.",
  "billing.currentPlanAndQuota": "Current plan & credits",
  "billing.ledger": "Credit activity",

  /* ---------------- 计费：周期与价格 ---------------- */
  "billing.interval.MONTHLY": "Monthly",
  "billing.interval.ANNUAL": "Annual",
  "billing.period.MONTHLY": "monthly",
  "billing.period.ANNUAL": "annual",
  "billing.interval.saveBadge": "Save {percent}%",
  "billing.price.free": "Free",
  "billing.price.perMonth": "/ month",
  "billing.price.perMonthAnnual": "/ month, billed annually",
  "billing.price.annualTotal": "Annual total: {price}",

  /* ---------------- 计费：计划卡片 ---------------- */
  "billing.plan.recommended": "Recommended",
  "billing.plan.quotaPerMonth": "{count} credits / month",
  "billing.plan.quotaPerYear": "{count} credits / year",
  "billing.plan.incrementalEnabled": "Automatic incremental scan",
  "billing.plan.actionCurrent": "Current plan",
  "billing.plan.actionUpgrade": "Upgrade",
  "billing.plan.actionDowngrade": "Downgrade",
  "billing.plan.actionDowngradeToFree": "Downgrade to Free",

  /* ---------------- 计费：当前计划与配额 ---------------- */
  "billing.quota.heading": "Current plan",
  "billing.quota.usedLabel": "Credits used",
  "billing.quota.includedRemaining": "Included credits remaining ({period})",
  "billing.quota.welcomeRemaining": "Welcome credits remaining",
  "billing.quota.totalRemaining": "Total credits remaining",

  /* ---------------- 计费：额度明细 ---------------- */
  "billing.ledger.tab.grants": "Credits granted",
  "billing.ledger.tab.consumptions": "Credits used",
  "billing.ledger.column.time": "Date",
  "billing.ledger.column.amount": "Credits",
  "billing.ledger.column.source": "Source",
  "billing.ledger.column.remaining": "Remaining",
  "billing.ledger.column.expiresAt": "Expires at",
  "billing.ledger.column.taskBatch": "Task batch",
  "billing.ledger.column.consumed": "Credits used",
  "billing.ledger.column.result": "Task result",
  "billing.ledger.loadingGrants": "Loading credit grants…",
  "billing.ledger.emptyGrants": "No credit grants yet.",
  "billing.ledger.footnoteGrants":
    "Remaining is the amount still available from this source after usage, reservations, and expiration. Expired or voided sources show 0.",
  "billing.ledger.loadingConsumptions": "Loading credit usage…",
  "billing.ledger.emptyConsumptions": "No credit usage yet.",
  "billing.ledger.footnoteConsumptions":
    "Grouped by task batch: multiple uses in the same batch are combined into one row. Reservations only hold credits; tasks with no usage and expired or voided credits are not shown here.",
  "billing.ledger.loadMore": "Load more",
  "billing.ledger.neverExpires": "Never expires",
  "billing.ledger.expired": "Expired",
  "billing.ledger.voided": "Voided",
  "billing.ledger.loadFailed":
    "Failed to load credit activity. Refresh the page and try again.",
  "billing.ledger.result.inProgress": "In progress: {done} / {total}",
  "billing.ledger.result.success": "Successful: {success} / {total} total",
  "billing.ledger.result.failed": "Failed: {count}",
  "billing.ledger.result.skipped": "Skipped: {count}",
  "billing.ledger.taskType.generation": "Generation task",

  /* ---------------- 计费：额度桶 / 来源 / 批次状态 ---------------- */
  "billing.bucket.FREE_MONTHLY_INCLUDED": "Free monthly credits",
  "billing.bucket.MONTHLY_INCLUDED": "Plan monthly credits",
  "billing.bucket.ANNUAL_INCLUDED": "Plan annual credits",
  "billing.bucket.WELCOME": "Welcome credits",
  "billing.bucket.OVERAGE_PACK": "Overage pack",
  "billing.source.installGift": "Install bonus",
  "billing.source.firstPaidGift": "First paid-plan bonus",
  "billing.source.welcomeGift": "Welcome bonus",
  "billing.source.monthlyAuto": "Monthly grant",
  "billing.source.subscription": "Plan subscription",
  "billing.source.overagePurchase": "Overage pack purchase",
  "billing.batchStatus.IN_PROGRESS": "In progress",
  "billing.batchStatus.COMPLETED": "Completed",
  "billing.batchStatus.FAILED": "Failed",
  "billing.batchStatus.unknown": "Settled",

  /* ---------------- 计费：请求错误 ---------------- */
  "billing.requestFailed": "Request failed ({status})",
  "billing.changePlanFailed":
    "Could not open the Shopify plan page. Please try again.",

  /* ---------------- 首次扫描说明 ---------------- */
  "onboarding.title": "First scan notice",
  "onboarding.sectionTitle": "Please review the following before you begin",
  "onboarding.submit": "Start scan",
  "onboarding.submitting": "Starting...",
  "onboarding.creatingJob": "Creating scan task. Please wait...",
  "onboarding.actionHint": "Please confirm the notice and select at least one image type.",
  "onboarding.submitWithScope": "Start scan ({count} image types)",
  "onboarding.previewMode":
    "Development preview: you can review the notice and scope options, but no scan will be started.",
  "onboarding.error.notAcknowledged":
    "Please read and confirm the notice above before starting the scan.",
  "onboarding.error.noScope": "Select at least one image type.",
  "onboarding.table.imageType": "Image type",
  "onboarding.table.description": "Description",
  "onboarding.notice.summaryHeading": "What this scan will do",
  "onboarding.notice.summaryIntro":
    "We will read the image types you select and the necessary store information to identify missing alt text. Scanning does not use AI or write back to your store.",
  "onboarding.notice.detailsSummary":
    "View purposes, data retention and AI usage details",
  "onboarding.notice.scanIntro":
    "This scan will cover the following four types of image resources in your store:",
  "onboarding.notice.excluded":
    "Images embedded in rich-text content are **not** included in this scan and will not be read or processed.",
  "onboarding.notice.purposeHeading": "How scan results are used",
  "onboarding.notice.purposeIntro": "Scan results are used to:",
  "onboarding.notice.purposeIdentify":
    "• **Identify images missing alt text** and track completion by image type",
  "onboarding.notice.purposeDashboard":
    "• **Show a dashboard** so you can see at a glance which images need attention first",
  "onboarding.notice.purposeFoundation":
    "• **Provide the data needed for future AI generation and writeback**",
  "onboarding.notice.purposeNoAds":
    "Scan results are not used for advertising, analytics, or any third-party commercial purposes.",
  "onboarding.notice.retentionHeading": "Data retention",
  "onboarding.notice.retentionIntro":
    "Different types of data are retained as follows:",
  "onboarding.notice.retentionDataType": "Data type",
  "onboarding.notice.retentionRule": "Retention rule",
  "onboarding.notice.retentionScanCache": "Scan result cache",
  "onboarding.notice.retentionScanCacheRule":
    "The latest scan result is kept and replaced automatically when a new scan completes; deleted when the app is uninstalled",
  "onboarding.notice.retentionDraft": "AI-generated drafts",
  "onboarding.notice.retentionDraftRule":
    "Kept for 30 days, then deleted automatically",
  "onboarding.notice.retentionAudit": "Writeback audit records",
  "onboarding.notice.retentionAuditRule":
    "Kept for 90 days, then deleted automatically",
  "onboarding.notice.retentionDecorative": "Decorative image marks",
  "onboarding.notice.retentionDecorativeRule":
    "Stored persistently and not cleared automatically; you can remove a mark at any time",
  "onboarding.notice.retentionNote":
    "You can view these records in the app at any time during the retention period.",
  "onboarding.notice.aiHeading": "How AI is used",
  "onboarding.notice.aiScanNoAi":
    "**No AI services are involved during scanning.** Your images are not sent to any third party during a scan.",
  "onboarding.notice.aiWhenClicked":
    'Only when you **click "Generate alt text"** will the system send the following necessary information to AI services:',
  "onboarding.notice.aiDataImageUrl":
    "• The Shopify image URL for each selected image",
  "onboarding.notice.aiDataContext":
    "• Necessary context, such as the associated product name",
  "onboarding.notice.aiPromises": "We promise that:",
  "onboarding.notice.aiPromiseNoDownload":
    "• The original image files will not be downloaded, stored, or cached long term",
  "onboarding.notice.aiPromiseNoAutoGenerate":
    "• AI generation will never start automatically; you must initiate it",
  "onboarding.notice.aiPromiseNoAutoWriteback":
    "• Nothing will be written back to your store unless you start the process. Once started, generated alt text is written directly to your store without per-image confirmation",
  "onboarding.notice.aiPromiseNoExistingAlt":
    "• Images that already have alt text are not processed",
  "onboarding.notice.disclaimer":
    "**Important:** AltText Magic helps fill in missing image alt text and improve image-level accessibility basics. It **does not replace** a site-wide accessibility audit, legal review, or compliance certification. For compliance needs, consult a qualified professional.",
  "onboarding.notice.ack":
    "I have read and understood the notice above and confirm that I can start the scan.",

  /* ---------------- 首次扫描：scope 勾选 ---------------- */
  "onboarding.scope.desc":
    "Choose which image types to scan. All are selected by default.",
  "onboarding.scope.selectAll": "Select all",
  "onboarding.scope.deselectAll": "Deselect all",
  "onboarding.scope.required":
    "Select at least one image type before starting the scan.",
} satisfies Record<MessageKey, string>;
