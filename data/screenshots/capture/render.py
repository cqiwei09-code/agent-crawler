#!/usr/bin/env python3
"""把真实终端帧（含 ANSI SGR）渲染成 PNG（一次性取证脚本，不属于项目实现）。

输入为 tmux capture-pane -e 的输出；输出为等宽字体渲染的终端截图。
列宽口径与 tmux/pi-tui 一致：CJK 全角（W/F）2 列，其余（含 ambiguous 制表符）
1 列。只做视觉还原，不增删任何文本。
"""
import re
import sys
import unicodedata

from PIL import Image, ImageDraw, ImageFont

REGULAR = ('/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', 5)  # Mono CJK JP
BOLD = ('/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc', 5)        # Mono CJK JP Bold
SIZE = 26
CELL_W = SIZE // 2
CELL_H = int(SIZE * 1.45)
PAD = 28
BG = (30, 30, 38)
FG = (228, 228, 236)

PALETTE = {
    31: (214, 92, 92),     # red
    32: (110, 200, 120),   # green
    34: (98, 156, 230),    # blue
    141: (180, 140, 255),  # purple 38;5;141
}
SGR = re.compile(r'\x1b\[([0-9;]*)m')


def cell_width(ch):
    return 2 if unicodedata.east_asian_width(ch) in ('W', 'F') else 1


def cells_of(text):
    """Split one line into (char, fg, bold, dim) cells applying SGR state."""
    out = []
    fg, bold, dim = None, False, False
    pos = 0
    for match in SGR.finditer(text):
        for ch in text[pos:match.start()]:
            out.append((ch, fg, bold, dim))
        codes = [int(c) for c in match.group(1).split(';') if c != ''] or [0]
        i = 0
        while i < len(codes):
            code = codes[i]
            if code == 0:
                fg, bold, dim = None, False, False
            elif code == 1:
                bold = True
            elif code == 2:
                dim = True
            elif code == 22:
                bold = dim = False
            elif code in (38, 48) and i + 2 < len(codes) and codes[i + 1] == 5:
                if code == 38:
                    fg = codes[i + 2]
                i += 2
            elif 30 <= code <= 37 or 90 <= code <= 97:
                fg = code
            elif code == 39:
                fg = None
            i += 1
        pos = match.end()
    for ch in text[pos:]:
        out.append((ch, fg, bold, dim))
    return out


def main(src, dst, cols=132):
    lines = open(src, encoding='utf-8').read().split('\n')
    if lines and lines[-1] == '':
        lines.pop()
    rows = [cells_of(line) for line in lines]

    img = Image.new('RGB', (PAD * 2 + cols * CELL_W, PAD * 2 + len(rows) * CELL_H), BG)
    draw = ImageDraw.Draw(img)
    regular = ImageFont.truetype(REGULAR[0], SIZE, index=REGULAR[1])
    bold_font = ImageFont.truetype(BOLD[0], SIZE, index=BOLD[1])

    for r, row in enumerate(rows):
        x = PAD
        y = PAD + r * CELL_H
        for ch, fg, bold, dim in row:
            if ch != ' ':
                color = PALETTE.get(fg, FG)
                if dim:
                    color = tuple(int(c * 0.62) for c in color)
                draw.text((x, y), ch, font=bold_font if bold else regular, fill=color)
            x += CELL_W * cell_width(ch)
    img.save(dst)
    print(f'{dst}: {img.width}x{img.height}, {len(rows)} rows, canvas {cols} cols')


if __name__ == '__main__':
    src, dst = sys.argv[1], sys.argv[2]
    cols = int(sys.argv[3]) if len(sys.argv) > 3 else 132
    main(src, dst, cols)
