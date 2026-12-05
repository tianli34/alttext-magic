/**
 * File: app/i18n/rich-text.tsx
 * Purpose: 渲染带强调标记的字典文案。
 *
 * 为什么需要它：字典是纯字符串，无法表达「这句话中间有几个字要加粗」。
 * 说明类文案（首次扫描说明、合规声明）里加粗是信息层级的一部分，
 * 去掉加粗会削弱「不在扫描范围内」「不替代合规审查」这类关键否定表述。
 * 因此约定用 `**强调**` 标记，由本组件还原为 <strong>。
 *
 * 约定：`**` 成对出现；落单的 `**` 会原样展示（便于一眼发现漏写）。
 */
import type { ReactNode } from "react";

/** 拆分结果：偶数下标是普通文本，奇数下标是强调文本 */
const EMPHASIS_PATTERN = /\*\*(.+?)\*\*/g;

export interface RichMessageProps {
  /** 含 `**强调**` 标记的文案 */
  text: string;
}

export function RichMessage({ text }: RichMessageProps): ReactNode {
  const parts = text.split(EMPHASIS_PATTERN);

  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? <strong key={index}>{part}</strong> : part,
      )}
    </>
  );
}
