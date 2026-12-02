"""由源图 docs/应用图标.png 生成站点图标资源。

用法: python scripts/generate-app-icons.py

产出:
  public/favicon.ico            多尺寸 ICO(16/32/48),浏览器地址栏/书签
  docs/app-icon-1200.png        1200x1200,Shopify Partner Dashboard 应用图标上传用(≤1 MB)
  docs/app-icon-1200.jpg        同尺寸 JPG 备用版(后台不接受调色板 PNG 时使用)

说明: 应用为 embedded=true, 运行在 Shopify Admin iframe 内, 用户可见的应用图标
来自 Partner Dashboard 上传的 1200x1200, 而非站点 favicon。因此不再生成
favicon-16/32.png 与 apple-touch-icon.png —— 它们只影响 iframe 外的直接访问,
且 apple-touch-icon 在后台应用场景下没有使用入口。
"""

import io
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "docs" / "应用图标.png"
PUBLIC = ROOT / "public"

ICO_SIZES = [(16, 16), (32, 32), (48, 48)]

# Partner Dashboard 应用图标上限 1 MB(按十进制 1,000,000 字节从严判定)
DASHBOARD_ICON_MAX_BYTES = 1_000_000
DASHBOARD_ICON_SIZE = 1200


def png_bytes(img: Image.Image) -> bytes:
    """把图像压成 PNG 字节流,用于判断是否超出体积上限。"""
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True, compress_level=9)
    return buf.getvalue()


def build_dashboard_icon(img: Image.Image) -> Image.Image:
    """生成符合体积限制的 1200x1200 应用图标。

    源图为大面积平滑渐变,24 位 PNG 压缩后约 1.03 MB 会超限;此时降为 256 色调色板
    并开启误差扩散抖动。图标实际展示尺寸 ≤300px,量化后肉眼无差异。
    """
    big = img.resize((DASHBOARD_ICON_SIZE, DASHBOARD_ICON_SIZE), Image.LANCZOS)
    if len(png_bytes(big)) <= DASHBOARD_ICON_MAX_BYTES:
        return big
    return big.quantize(colors=256, method=Image.MEDIANCUT, dither=Image.Dither.FLOYDSTEINBERG)


def main() -> None:
    if not SOURCE.exists():
        raise SystemExit(f"源图不存在: {SOURCE}")

    PUBLIC.mkdir(parents=True, exist_ok=True)
    src = Image.open(SOURCE).convert("RGB")
    # 源图若不是正方形,居中裁切为正方形后再缩放,避免比例失真
    side = min(src.size)
    left = (src.width - side) // 2
    top = (src.height - side) // 2
    src = src.crop((left, top, left + side, top + side))

    ico_path = PUBLIC / "favicon.ico"
    src.save(ico_path, format="ICO", sizes=ICO_SIZES)
    print(f"生成 {ico_path.relative_to(ROOT)} (多尺寸 ICO: {ICO_SIZES})")

    # Shopify Partner Dashboard 应用图标:1200x1200、不透明、≤1 MB
    dashboard_icon = ROOT / "docs" / "app-icon-1200.png"
    icon = build_dashboard_icon(src)
    data = png_bytes(icon)
    dashboard_icon.write_bytes(data)
    print(
        f"生成 {dashboard_icon.relative_to(ROOT)} "
        f"(1200x1200, {len(data) / 1024:.0f} KB, {'RGB' if icon.mode == 'RGB' else '256 色'})"
    )

    # JPG 备用版:若后台不接受调色板 PNG,可直接上传这张(体积更小且无抖动噪点)
    dashboard_jpg = ROOT / "docs" / "app-icon-1200.jpg"
    icon.convert("RGB").save(
        dashboard_jpg, format="JPEG", quality=95, optimize=True, subsampling=0
    )
    print(f"生成 {dashboard_jpg.relative_to(ROOT)} "
          f"({dashboard_jpg.stat().st_size / 1024:.0f} KB)")


if __name__ == "__main__":
    main()
