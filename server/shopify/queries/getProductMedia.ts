/**
 * File: server/shopify/queries/getProductMedia.ts
 * Purpose: 读取单个 Shopify Product 的身份（title / handle）与全部 MediaImage
 *          （id / alt / image.url），支持游标分页，空 media 返回 []。
 *
 * 说明：商品 title / handle 与 media 共用同一个 GraphQL 文档（不额外增加请求与成本），
 *       供增量扫描把商品身份一并带回归档层，避免 alt_target.display_title /
 *       display_handle 因缺少元数据而长期为 null（表现为候选列表「未命名资源」）。
 */

import type { Session } from "@shopify/shopify-api";
import { executeShopifyGraphql } from "../../modules/writeback/mutations/mutation-utils";
import type { ShopifyGraphqlResponse } from "../../modules/writeback/writeback.types";

const PRODUCT_MEDIA_QUERY = /* GraphQL */ `
  query GetProductMedia($productId: ID!, $first: Int!, $after: String) {
    product(id: $productId) {
      title
      handle
      media(first: $first, after: $after) {
        nodes {
          ... on MediaImage {
            id
            alt
            image {
              url
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
`;

interface MediaImageNode {
  id: string;
  alt: string | null;
  image: { url: string } | null;
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface ProductMediaResponse {
  product?: {
    title?: string | null;
    handle?: string | null;
    media?: {
      nodes: MediaImageNode[];
      pageInfo: PageInfo;
    } | null;
  } | null;
}

export interface ProductMediaItem {
  id: string;
  alt: string | null;
  url: string;
}

/** 商品身份元数据（用于回填 alt_target.display_title / display_handle） */
export interface ProductIdentity {
  title: string | null;
  handle: string | null;
}

export interface ProductMediaSnapshot {
  product: ProductIdentity;
  media: ProductMediaItem[];
}

/** 空串 / 全空白统一视为缺失，避免把 "" 写进 title 字段 */
function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 读取商品身份与全部 MediaImage。
 *
 * title / handle 与 media 共用同一个分页查询文档，因此不产生额外请求；
 * 多页时每页都会返回相同的商品身份，取首次出现的值即可。
 */
export async function getProductMediaSnapshot(params: {
  session: Session;
  shopifyGid: string;
}): Promise<ProductMediaSnapshot> {
  const allNodes: MediaImageNode[] = [];
  const identity: ProductIdentity = { title: null, handle: null };
  let cursor: string | null = null;
  let hasNextPage = true;

  while (hasNextPage) {
    const result: ShopifyGraphqlResponse<ProductMediaResponse> =
      await executeShopifyGraphql<ProductMediaResponse>({
        session: params.session,
        query: PRODUCT_MEDIA_QUERY,
        variables: {
          productId: params.shopifyGid,
          first: 250,
          after: cursor,
        },
        cost: 10,
      });

    if (result.errors?.length) {
      throw new Error(
        `GraphQL errors: ${result.errors.map((e: { message: string }) => e.message).join("; ")}`,
      );
    }

    const product = result.data?.product;
    identity.title = identity.title ?? normalizeOptionalText(product?.title);
    identity.handle = identity.handle ?? normalizeOptionalText(product?.handle);

    const media:
      | { nodes: MediaImageNode[]; pageInfo: PageInfo }
      | null
      | undefined = product?.media;
    const nodes = media?.nodes ?? [];
    allNodes.push(...nodes);

    hasNextPage = media?.pageInfo?.hasNextPage ?? false;
    cursor = media?.pageInfo?.endCursor ?? null;
  }

  return {
    product: identity,
    media: allNodes
      .filter((node) => node.image?.url)
      .map((node) => ({
        id: node.id,
        alt: node.alt,
        url: node.image!.url,
      })),
  };
}
