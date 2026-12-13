/**
 * File: app/components/dashboard/icons.tsx
 * Purpose: Dashboard 首页专用的内联线性图标集。
 *
 * 统一规范：24×24 viewBox、stroke = currentColor、线宽 1.8、圆角端点，
 * 尺寸由调用方通过 size 控制（默认 16px）。全部为纯展示组件，不承载业务逻辑。
 */
import type { SVGProps } from "react";

/** 图标公共属性：size 控制宽高，其余透传给 svg */
export type IconProps = SVGProps<SVGSVGElement> & { size?: number };

/** 生成单个图标的公共 svg 属性 */
function svgProps({ size = 16, ...rest }: IconProps) {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
    ...rest,
  };
}

/** 雷达扫描：Hero「扫描」按钮与扫描状态 */
export function ScanRadarIcon(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="4.5" />
      <path d="M12 12l6-6" />
      <circle cx="12" cy="12" r="1.1" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** 星光：Hero「一键处理」按钮（AI 生成语义） */
export function SparklesIcon(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 3.5l1.7 4.3 4.3 1.7-4.3 1.7L12 15.5l-1.7-4.3L6 9.5l4.3-1.7z" />
      <path d="M18.5 15.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z" />
      <path d="M5.5 3.5l.7 1.7 1.7.7-1.7.7-.7 1.7-.7-1.7-1.7-.7 1.7-.7z" />
    </svg>
  );
}

/** 时钟：Hero「上次全量扫描」信息胶囊 */
export function ClockIcon(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </svg>
  );
}

/** 图片叠层：Hero「总计 N 张」信息胶囊 */
export function ImagesIcon(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <rect x="3.5" y="6.5" width="17" height="13" rx="2.5" />
      <path d="M5.5 16l4-4 3.2 3.2 2.6-2.6 3.7 3.7" />
      <circle cx="9" cy="10.6" r="1.4" />
      <path d="M7 4.5h10" />
    </svg>
  );
}

/** 额度表：额度卡片头部图标 */
export function GaugeIcon(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M4.5 17a8.5 8.5 0 1 1 15 0" />
      <path d="M12 17l4.2-5.4" />
      <circle cx="12" cy="17" r="1.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** 警示三角：加载失败横幅 */
export function AlertIcon(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M12 4.5L21 19.5H3z" />
      <path d="M12 10v4" />
      <circle cx="12" cy="17" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** 右箭头：卡片跳转链接 */
export function ArrowRightIcon(props: IconProps) {
  return (
    <svg {...svgProps(props)}>
      <path d="M5 12h13" />
      <path d="M13.5 6.5L19 12l-5.5 5.5" />
    </svg>
  );
}
