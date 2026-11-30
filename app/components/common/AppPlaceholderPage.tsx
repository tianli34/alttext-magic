/**
 * 占位页面壳组件。
 * 统一渲染 Embedded App Phase 1 的极简 Polaris 页面内容，避免各页面重复结构。
 */
import type { ReactNode } from "react";

type AppPlaceholderPageProps = {
  title: string;
  description: string;
  /** 可选附加内容, 渲染在描述文案下方(如外链入口) */
  children?: ReactNode;
};

export function AppPlaceholderPage({
  title,
  description,
  children,
}: AppPlaceholderPageProps) {
  return (
    <s-page heading={title}>
      <s-section heading={title}>
        <s-box
          padding="base"
          borderWidth="base"
          borderRadius="base"
          background="subdued"
        >
          <s-stack direction="block" gap="small">
            <s-heading>{title}</s-heading>
            <s-paragraph>{description}</s-paragraph>
            {children}
          </s-stack>
        </s-box>
      </s-section>
    </s-page>
  );
}
