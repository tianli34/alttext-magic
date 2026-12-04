/**
 * File: tests/unit/generation/prompt-engine.test.ts
 * Purpose: Prompt 引擎的上下文契约与标题清洗回归测试。
 *
 * 背景（真实缺陷）：
 *   ContextBuilderService 写入的 key 是 resourceTitle，而 prompt-engine 只读
 *   productTitle / collectionTitle / articleTitle / title，两者从未对齐。
 *   结果是 RESOURCE_SPECIFIC 分支永远落到「无可用资源元数据」，但原始快照又被
 *   JSON.stringify 全量塞进 Prompt —— 模型看得见标题却没有任何使用指令，只能逐字照抄。
 *   实测产出：
 *     "The Inventory Not Tracked Snowboard in purple, with geometric graphics..."
 *   "Inventory Not Tracked" 是 Shopify 的库存字段态文案，不是产品名。
 *
 * 本测试锁三件事：
 *   1. resourceTitle 必须被识别（并保留旧 key 兼容）；
 *   2. 脏标题必须在进入 Prompt 前被剥离，JSON 块里也不能残留；
 *   3. 标题被剥空时降级为「无资源元数据」，而不是把空串塞给模型。
 */
import { describe, expect, it } from 'vitest';
import { AltDraftContextMode } from '@prisma/client';

import { buildPrompt } from '../../../server/ai/prompt-engine.server';
import {
  resolveResourceName,
  sanitizeContextSnapshot,
  sanitizeResourceTitle,
} from '../../../server/ai/resource-title.server';

const IMAGE_URL = 'https://cdn.shopify.com/s/files/1/0000/products/snowboard.jpg';

describe('sanitizeResourceTitle', () => {
  it('剥离库存字段态文案，保留真实品类', () => {
    expect(sanitizeResourceTitle('Inventory Not Tracked Snowboard')).toBe('Snowboard');
  });

  it('剥离 Copy of 前缀并清理残留分隔符', () => {
    expect(sanitizeResourceTitle('Copy of - Blue Mug')).toBe('Blue Mug');
  });

  it('整条标题都是噪声时返回 null', () => {
    expect(sanitizeResourceTitle('Inventory Not Tracked')).toBeNull();
    expect(sanitizeResourceTitle('Untitled')).toBeNull();
    expect(sanitizeResourceTitle('   ')).toBeNull();
  });

  it('纯编号（无字母）视为无意义标题', () => {
    expect(sanitizeResourceTitle('12345-678')).toBeNull();
  });

  it('不误伤含 test / draft 字样的合法商品名', () => {
    expect(sanitizeResourceTitle('Test Tube Rack')).toBe('Test Tube Rack');
    expect(sanitizeResourceTitle('Draft Horse Figurine')).toBe('Draft Horse Figurine');
  });

  it('超长标题在单词边界截断', () => {
    const long = 'Snowboard '.repeat(20).trim();
    const result = sanitizeResourceTitle(long);
    expect(result).not.toBeNull();
    expect(result!.length).toBeLessThanOrEqual(120);
    expect(result!.endsWith('Snowboard')).toBe(true);
  });
});

describe('sanitizeContextSnapshot / resolveResourceName', () => {
  it('清洗标题且不修改入参', () => {
    const input = { resourceTitle: 'Inventory Not Tracked Snowboard', filename: 'a.jpg' };
    const output = sanitizeContextSnapshot(input);

    expect(output.resourceTitle).toBe('Snowboard');
    expect(input.resourceTitle).toBe('Inventory Not Tracked Snowboard');
  });

  it('标题被剥空时整键删除，避免模型从 JSON 里抄到脏值', () => {
    const output = sanitizeContextSnapshot({ resourceTitle: 'Inventory Not Tracked' });
    expect('resourceTitle' in output).toBe(false);
    expect(resolveResourceName(output)).toBeNull();
  });

  it('resourceTitle 优先于历史 key', () => {
    expect(
      resolveResourceName({ resourceTitle: 'Real Name', productTitle: 'Legacy Name' }),
    ).toBe('Real Name');
  });

  it('兼容历史 key（productTitle）', () => {
    expect(resolveResourceName({ productTitle: 'Test Shoe' })).toBe('Test Shoe');
  });
});

describe('buildPrompt — RESOURCE_SPECIFIC', () => {
  it('读取 resourceTitle 并注入资源名指令（旧实现此处恒为「无元数据」）', () => {
    const { userPrompt } = buildPrompt(
      IMAGE_URL,
      { resourceType: 'PRODUCT', resourceTitle: 'Aurora Snowboard', filename: 'a.jpg' },
      AltDraftContextMode.RESOURCE_SPECIFIC,
    );

    expect(userPrompt).toContain('Aurora Snowboard');
    expect(userPrompt).toContain('part of a product titled');
    expect(userPrompt).not.toContain('No specific resource metadata available');
  });

  it('脏标题被清洗后才进入指令与 JSON 块', () => {
    const { userPrompt } = buildPrompt(
      IMAGE_URL,
      { resourceType: 'PRODUCT', resourceTitle: 'Inventory Not Tracked Snowboard' },
      AltDraftContextMode.RESOURCE_SPECIFIC,
    );

    expect(userPrompt).toContain('titled "Snowboard"');
    expect(userPrompt).not.toContain('Inventory Not Tracked');
  });

  it('标题被剥空时降级为无元数据分支', () => {
    const { userPrompt } = buildPrompt(
      IMAGE_URL,
      { resourceType: 'PRODUCT', resourceTitle: 'Inventory Not Tracked' },
      AltDraftContextMode.RESOURCE_SPECIFIC,
    );

    expect(userPrompt).toContain('No specific resource metadata available');
    expect(userPrompt).not.toContain('Inventory Not Tracked');
  });

  it('COLLECTION 类型使用 collection 措辞', () => {
    const { userPrompt } = buildPrompt(
      IMAGE_URL,
      { resourceType: 'COLLECTION', resourceTitle: 'Summer Sale' },
      AltDraftContextMode.RESOURCE_SPECIFIC,
    );

    expect(userPrompt).toContain('part of a collection titled "Summer Sale"');
  });

  it('中文 locale 走中文措辞', () => {
    const { userPrompt, systemPrompt } = buildPrompt(
      IMAGE_URL,
      { resourceType: 'PRODUCT', resourceTitle: '极光雪板' },
      AltDraftContextMode.RESOURCE_SPECIFIC,
      'zh-CN',
    );

    expect(userPrompt).toContain('商品「极光雪板」');
    expect(systemPrompt).toContain('40 个汉字');
  });
});

describe('buildPrompt — 中立模式不泄露标题', () => {
  it('SHARED_NEUTRAL 不出现任何产品名', () => {
    const { userPrompt } = buildPrompt(
      IMAGE_URL,
      { usageCount: 3, filename: 'a.jpg', resourceTitle: 'Secret Product' },
      AltDraftContextMode.SHARED_NEUTRAL,
    );

    expect(userPrompt).not.toContain('Secret Product');
  });

  it('FILE_NEUTRAL 不出现任何产品名', () => {
    const { userPrompt } = buildPrompt(
      IMAGE_URL,
      { filename: 'a.jpg', resourceTitle: 'Secret Product' },
      AltDraftContextMode.FILE_NEUTRAL,
    );

    expect(userPrompt).not.toContain('Secret Product');
  });
});

describe('buildPrompt — 硬性规则', () => {
  it('英文 system prompt 含「只描述可见内容」与「系统字段用语不照抄」', () => {
    const { systemPrompt } = buildPrompt(
      IMAGE_URL,
      { resourceTitle: 'Aurora Snowboard' },
      AltDraftContextMode.RESOURCE_SPECIFIC,
    );

    expect(systemPrompt).toContain('Describe ONLY what is visible in the image');
    expect(systemPrompt).toContain('system or internal wording');
    expect(systemPrompt).toContain('under 125 characters');
  });
});
