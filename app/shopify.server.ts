import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { persistOfflineShopSession, fetchAndSaveShopTimezone } from "../server/modules/shop/shop.service";
import { bootstrapShopBilling } from "../server/modules/billing/bootstrap-shop-billing.server";

// 独立预览只认显式 ARENA_PREVIEW=1（不叠加 NODE_ENV，兼容生产构建下运行的预览环境）。
const isPreview = process.env.ARENA_PREVIEW === "1";

// 独立预览不连接数据库；正式模式仍使用 Prisma Session storage。
const previewSessionStorage = {
  storeSession: async () => true,
  loadSession: async () => undefined,
  deleteSession: async () => true,
  deleteSessions: async () => true,
  findSessionsByShop: async () => [],
};

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.April26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "https://localhost:3222",
  authPathPrefix: "/auth",
  sessionStorage: isPreview
    ? previewSessionStorage
    : new PrismaSessionStorage(prisma, { tableName: "Session" }),
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  hooks: {
    afterAuth: async ({ session }) => {
      // 1. 持久化店铺安装记录
      const { shopId } = await persistOfflineShopSession({ session });
      // 2. 获取店铺时区（非关键，失败不影响安装）
      await fetchAndSaveShopTimezone(session);
      // 3. 初始化计费订阅与安装欢迎额度（幂等）
      await bootstrapShopBilling(shopId);
    },
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.April26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
