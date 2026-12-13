/**
 * File: app/components/dashboard/BrandMark.tsx
 * Purpose: AltText Magic 品牌标志（内联 SVG，不依赖外部图片资源）。
 *
 * 视觉与商店素材 docs/store-assets/feature-image-1600x900.png 对齐：
 * 靛蓝→紫罗兰渐变的圆角方块 + 白色「相框 + 星光」字形。
 * 渐变 id 用 useId 生成，页面上出现多个实例时不会互相串色。
 */
import { useId } from "react";

interface BrandMarkProps {
  /** 渲染尺寸（px），默认 26 */
  size?: number;
  className?: string;
}

export function BrandMark({ size = 26, className }: BrandMarkProps) {
  const gradientId = useId();

  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role="img"
      aria-label="AltText Magic"
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#5b5bf6" />
          <stop offset="1" stopColor="#8b5cf6" />
        </linearGradient>
      </defs>
      {/* 底板：渐变圆角方块 */}
      <rect width="32" height="32" rx="9" fill={`url(#${gradientId})`} />
      {/* 相框 */}
      <rect
        x="7"
        y="9.5"
        width="18"
        height="13.5"
        rx="3"
        fill="none"
        stroke="#ffffff"
        strokeWidth="1.9"
      />
      {/* 框内山形 + 太阳 */}
      <path
        d="M8.6 20.4l4.2-4.2 3.3 3.3 2.7-2.7 4.6 4.6"
        fill="none"
        stroke="#ffffff"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="13.2" cy="14.4" r="1.5" fill="#ffffff" />
      {/* 右上角星光：呼应「AI 生成」 */}
      <path
        d="M25.2 3.4l.85 2.1 2.1.85-2.1.85-.85 2.1-.85-2.1-2.1-.85 2.1-.85z"
        fill="#ffffff"
        opacity="0.95"
      />
    </svg>
  );
}
