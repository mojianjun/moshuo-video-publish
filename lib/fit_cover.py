# -*- coding: utf-8 -*-
"""
将 9:16 竖版封面与 16:9 横版封面按原图背景底色无损适配为抖音 3:4 竖封面与 4:3 横封面，
确保标题大字 100% 落在安全区内，避免抖音发文助手判定「封面文字展示不全」。
"""
import sys
from pathlib import Path
from PIL import Image


def sample_edge_bg(img: Image.Image):
    rgb = img.convert("RGB")
    w, h = rgb.size
    pts = [(2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3)]
    colors = [rgb.getpixel(p) for p in pts]
    # 取四角的平均底色（本项目封面均为纯色宣纸/夜墨/青瓷/黑金底）
    return tuple(round(sum(c[i] for c in colors) / len(colors)) for i in range(3))


def fit_to_ratio(src_path: Path, dst_path: Path, target_w: int, target_h: int, pad_ratio: float = 0.04):
    img = Image.open(src_path).convert("RGB")
    bg = sample_edge_bg(img)
    canvas = Image.new("RGB", (target_w, target_h), bg)

    inner_w = int(target_w * (1 - 2 * pad_ratio))
    inner_h = int(target_h * (1 - 2 * pad_ratio))
    scale = min(inner_w / img.width, inner_h / img.height)
    new_w = max(1, round(img.width * scale))
    new_h = max(1, round(img.height * scale))
    resized = img.resize((new_w, new_h), Image.Resampling.LANCZOS)

    x = (target_w - new_w) // 2
    y = (target_h - new_h) // 2
    canvas.paste(resized, (x, y))
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(dst_path, format="PNG", optimize=True)


def main():
    if len(sys.argv) != 5:
        print("用法: python fit_cover.py <mode:portrait|landscape> <src> <dst> <pad_ratio>", file=sys.stderr)
        sys.exit(2)
    mode = sys.argv[1]
    src = Path(sys.argv[2])
    dst = Path(sys.argv[3])
    pad = float(sys.argv[4])
    if mode == "portrait":
        fit_to_ratio(src, dst, 1080, 1440, pad)   # 抖音竖封面 3:4
    elif mode == "landscape":
        fit_to_ratio(src, dst, 1440, 1080, pad)   # 抖音横封面 4:3
    else:
        raise ValueError(f"不支持的模式: {mode}")


if __name__ == "__main__":
    main()
