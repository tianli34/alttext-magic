/**
 * File: app/routes/app.onboarding.tsx
 * Purpose: 首次扫描说明页路由。
 *          当 bootstrap 返回 needsNoticeAck=true 时展示此页面。
 *          用户阅读说明 → 勾选 scope → 确认 → 提交 scan/start → 跳转进度页。
 */
import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { getBootstrapData } from "../../server/modules/bootstrap/bootstrap.service";
import { OnboardingPage } from "../components/onboarding/OnboardingPage";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shopDomain = session.shop;

  const shop = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true },
  });

  if (!shop) {
    return Response.json({ error: "Shop not found" }, { status: 404 });
  }

  const bootstrap = await getBootstrapData(shop.id);

  return Response.json({
    needsNoticeAck: bootstrap.needsNoticeAck,
    noticeVersion: bootstrap.noticeVersion,
    scanScopeFlags: bootstrap.scanScopeFlags,
  });
};

export default OnboardingPage;
