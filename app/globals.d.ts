/**
 * File: app/globals.d.ts
 * Purpose: 全局类型声明。
 *          1) 样式模块声明；
 *          2) 让 Polaris Web Components（s-* 自定义元素）的类型在 React 19 下继续生效。
 *
 * 背景：@shopify/polaris-types 把每个 s-* 元素声明在**全局** `JSX.IntrinsicElements` 上。
 * React 18 的类型会读取全局 JSX，故自定义元素能自动生效；React 19 起 JSX 检查统一走
 * `React.JSX`，全局 JSX 不再参与，若不桥接会导致所有 s-* 元素的属性报 TS2322。
 * 因此这里把全局 JSX 的 IntrinsicElements 合并进 `react` 模块的 `JSX` 命名空间。
 */
import type { DetailedHTMLProps, HTMLAttributes } from "react";

type PolarisIntrinsicElements = JSX.IntrinsicElements;

declare module "*.css";

/**
 * 官方类型包未收录、但项目在用的自定义元素。
 * s-toast：不在 @shopify/polaris-types 与 @shopify/app-bridge-types 中，需自备声明。
 */
interface LocalIntrinsicElements {
  "s-toast": DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
    /** 提示文案 */
    content?: string;
  };
}

declare module "react" {
  namespace JSX {
    interface IntrinsicElements
      extends PolarisIntrinsicElements,
        LocalIntrinsicElements {}
  }
}
