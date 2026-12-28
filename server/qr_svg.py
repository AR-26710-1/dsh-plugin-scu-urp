"""
纯 Python 零依赖 ISO/IEC 18004 QR Code (SVG) 生成器
支持 Byte 模式 UTF-8 编码、Version 1~10、纠错级别 L/M、标准 GF(256) Reed-Solomon、
多块交错、8 种掩码惩罚分选优以及无亚像素缝隙的 SVG 游程路径输出。
"""
import base64
import functools
from typing import Dict, List, Tuple

# GF(256) 对数表与反对数表 (本原多项式 x^8 + x^4 + x^3 + x^2 + 1 = 0x11d)
_GF_EXP = [0] * 512
_GF_LOG = [0] * 256


def _init_gf_tables() -> None:
    val = 1
    for i in range(255):
        _GF_EXP[i] = val
        _GF_LOG[val] = i
        val <<= 1
        if val & 0x100:
            val ^= 0x11D
    for i in range(255, 512):
        _GF_EXP[i] = _GF_EXP[i - 255]


_init_gf_tables()


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]


def _rs_generator_poly(ec_len: int) -> List[int]:
    poly = [1]
    for i in range(ec_len):
        factor = [1, _GF_EXP[i]]
        res = [0] * (len(poly) + 1)
        for p_idx, p_coef in enumerate(poly):
            for f_idx, f_coef in enumerate(factor):
                res[p_idx + f_idx] ^= _gf_mul(p_coef, f_coef)
        poly = res
    return poly


def _rs_encode(data: List[int], ec_len: int) -> List[int]:
    gen = _rs_generator_poly(ec_len)
    buf = list(data) + [0] * ec_len
    for i in range(len(data)):
        coef = buf[i]
        if coef != 0:
            for j in range(1, len(gen)):
                buf[i + j] ^= _gf_mul(gen[j], coef)
    return buf[len(data):]


# ISO/IEC 18004 参数表 (Version 1..10, EC Level L / M)
# (ec_cw_per_block, g1_blocks, g1_data_cw, g2_blocks, g2_data_cw, remainder_bits)
_VERSION_SPEC: Dict[Tuple[int, str], Tuple[int, int, int, int, int, int]] = {
    (1, "L"): (7, 1, 19, 0, 0, 0),
    (1, "M"): (10, 1, 16, 0, 0, 0),
    (2, "L"): (10, 1, 34, 0, 0, 7),
    (2, "M"): (16, 1, 28, 0, 0, 7),
    (3, "L"): (15, 1, 55, 0, 0, 7),
    (3, "M"): (26, 1, 44, 0, 0, 7),
    (4, "L"): (20, 1, 80, 0, 0, 7),
    (4, "M"): (18, 2, 32, 0, 0, 7),
    (5, "L"): (26, 1, 108, 0, 0, 7),
    (5, "M"): (24, 2, 43, 0, 0, 7),
    (6, "L"): (18, 2, 68, 0, 0, 7),
    (6, "M"): (16, 4, 27, 0, 0, 7),
    (7, "L"): (20, 2, 78, 0, 0, 0),
    (7, "M"): (18, 4, 31, 0, 0, 0),
    (8, "L"): (24, 2, 97, 0, 0, 0),
    (8, "M"): (22, 2, 38, 2, 39, 0),
    (9, "L"): (30, 2, 116, 0, 0, 0),
    (9, "M"): (22, 3, 36, 2, 37, 0),
    (10, "L"): (18, 2, 68, 2, 69, 0),
    (10, "M"): (26, 4, 43, 1, 44, 0),
}

_ALIGNMENT_POSITIONS: Dict[int, List[int]] = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38],
    8: [6, 24, 42],
    9: [6, 26, 46],
    10: [6, 28, 50],
}

_EC_FORMAT_BITS = {"L": 0b01, "M": 0b00}


def _select_version(payload_len: int, ec_level: str) -> int:
    for ver in range(1, 11):
        _, g1_b, g1_d, g2_b, g2_d, _ = _VERSION_SPEC[(ver, ec_level)]
        total_data_cw = g1_b * g1_d + g2_b * g2_d
        count_bits = 8 if ver <= 9 else 16
        # 模式指示(4) + 字符计数(8/16) + 字节流(8*N)
        required_bits = 4 + count_bits + payload_len * 8
        if required_bits <= total_data_cw * 8:
            return ver
    raise ValueError(f"QR 内容过长 ({payload_len} 字节)，超出 Version 10 ({ec_level}) 容量上限")


def _encode_codewords(raw_bytes: bytes, ver: int, ec_level: str) -> List[int]:
    ec_cw, g1_b, g1_d, g2_b, g2_d, _ = _VERSION_SPEC[(ver, ec_level)]
    total_data_cw = g1_b * g1_d + g2_b * g2_d
    total_bits = total_data_cw * 8

    bits: List[int] = []

    def append_bits(val: int, length: int) -> None:
        for shift in range(length - 1, -1, -1):
            bits.append((val >> shift) & 1)

    # Byte mode (0100)
    append_bits(0b0100, 4)
    count_bits = 8 if ver <= 9 else 16
    append_bits(len(raw_bytes), count_bits)
    for b in raw_bytes:
        append_bits(b, 8)

    # Terminator (最多 4 个 0)
    rem = total_bits - len(bits)
    if rem > 0:
        bits.extend([0] * min(4, rem))

    # Byte boundary padding
    while len(bits) % 8 != 0:
        bits.append(0)

    # 交替填充 0xEC / 0x11
    pad_bytes = (0xEC, 0x11)
    pad_idx = 0
    while len(bits) < total_bits:
        append_bits(pad_bytes[pad_idx & 1], 8)
        pad_idx += 1

    data_cw = [0] * total_data_cw
    for i in range(total_data_cw):
        val = 0
        base = i * 8
        for k in range(8):
            val = (val << 1) | bits[base + k]
        data_cw[i] = val

    # 分块与 RS 纠错计算
    data_blocks: List[List[int]] = []
    ec_blocks: List[List[int]] = []
    offset = 0
    for _ in range(g1_b):
        blk = data_cw[offset:offset + g1_d]
        offset += g1_d
        data_blocks.append(blk)
        ec_blocks.append(_rs_encode(blk, ec_cw))
    for _ in range(g2_b):
        blk = data_cw[offset:offset + g2_d]
        offset += g2_d
        data_blocks.append(blk)
        ec_blocks.append(_rs_encode(blk, ec_cw))

    # 数据码字与纠错码字跨块交错
    interleaved: List[int] = []
    max_data_len = max(len(b) for b in data_blocks)
    for col in range(max_data_len):
        for blk in data_blocks:
            if col < len(blk):
                interleaved.append(blk[col])
    for col in range(ec_cw):
        for blk in ec_blocks:
            interleaved.append(blk[col])

    return interleaved


def _build_base_matrix(ver: int) -> Tuple[List[List[bool]], List[List[bool]]]:
    size = ver * 4 + 17
    modules = [[False] * size for _ in range(size)]
    is_function = [[False] * size for _ in range(size)]

    def set_fn(r: int, c: int, val: bool) -> None:
        modules[r][c] = val
        is_function[r][c] = True

    def place_finder(top: int, left: int) -> None:
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                rr, cc = top + dr, left + dc
                if not (0 <= rr < size and 0 <= cc < size):
                    continue
                if 0 <= dr <= 6 and 0 <= dc <= 6:
                    dist = max(abs(dr - 3), abs(dc - 3))
                    val = dist != 2
                else:
                    val = False
                set_fn(rr, cc, val)

    place_finder(0, 0)
    place_finder(0, size - 7)
    place_finder(size - 7, 0)

    # Timing patterns
    for i in range(8, size - 8):
        bit = (i & 1) == 0
        set_fn(6, i, bit)
        set_fn(i, 6, bit)

    # Alignment patterns
    pos = _ALIGNMENT_POSITIONS[ver]
    for r_center in pos:
        for c_center in pos:
            if (
                (r_center <= 8 and c_center <= 8)
                or (r_center <= 8 and c_center >= size - 9)
                or (r_center >= size - 9 and c_center <= 8)
            ):
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    dist = max(abs(dr), abs(dc))
                    set_fn(r_center + dr, c_center + dc, dist != 1)

    # 预留 Format Info 与 Dark Module
    for i in range(9):
        if i != 6:
            set_fn(8, i, False)
            set_fn(i, 8, False)
    for i in range(1, 8):
        set_fn(size - i, 8, False)
    for i in range(1, 9):
        set_fn(8, size - i, False)
    set_fn(size - 8, 8, True)

    # Version >= 7 写入 18 位版本信息
    if ver >= 7:
        rem = ver
        for _ in range(12):
            rem = (rem << 1) ^ (0x1F25 if (rem >> 11) else 0)
        ver_bits = (ver << 12) | rem
        for i in range(18):
            bit = bool((ver_bits >> i) & 1)
            a = size - 11 + (i % 3)
            b = i // 3
            set_fn(a, b, bit)
            set_fn(b, a, bit)

    return modules, is_function


def _place_data_bits(modules: List[List[bool]], is_function: List[List[bool]], codewords: List[int]) -> None:
    size = len(modules)
    bit_stream: List[bool] = []
    for cw in codewords:
        for shift in range(7, -1, -1):
            bit_stream.append(bool((cw >> shift) & 1))

    bit_idx = 0
    total_bits = len(bit_stream)
    col = size - 1
    upward = True

    while col > 0:
        if col == 6:
            col -= 1
        row_iter = range(size - 1, -1, -1) if upward else range(size)
        for row in row_iter:
            for dc in (0, -1):
                c = col + dc
                if not is_function[row][c]:
                    if bit_idx < total_bits:
                        modules[row][c] = bit_stream[bit_idx]
                        bit_idx += 1
                    else:
                        modules[row][c] = False
        upward = not upward
        col -= 2


def _mask_condition(mask_id: int, r: int, c: int) -> bool:
    if mask_id == 0:
        return (r + c) % 2 == 0
    if mask_id == 1:
        return r % 2 == 0
    if mask_id == 2:
        return c % 3 == 0
    if mask_id == 3:
        return (r + c) % 3 == 0
    if mask_id == 4:
        return (r // 2 + c // 3) % 2 == 0
    if mask_id == 5:
        return (r * c) % 2 + (r * c) % 3 == 0
    if mask_id == 6:
        return ((r * c) % 2 + (r * c) % 3) % 2 == 0
    return ((r + c) % 2 + (r * c) % 3) % 2 == 0


def _write_format_bits(modules: List[List[bool]], ec_level: str, mask_id: int) -> None:
    size = len(modules)
    data = (_EC_FORMAT_BITS[ec_level] << 3) | mask_id
    rem = data
    for _ in range(10):
        rem = (rem << 1) ^ (0x537 if (rem >> 9) else 0)
    fmt = ((data << 10) | rem) ^ 0x5412

    for i in range(15):
        bit = bool((fmt >> (14 - i)) & 1)
        # Copy 1 (左上)
        if i < 6:
            modules[8][i] = bit
        elif i < 8:
            modules[8][i + 1] = bit
        elif i == 8:
            modules[7][8] = bit
        else:
            modules[14 - i][8] = bit

        # Copy 2 (左下与右上)
        if i < 8:
            modules[size - 1 - i][8] = bit
        else:
            modules[8][size - 15 + i] = bit


def _penalty_score(modules: List[List[bool]]) -> int:
    size = len(modules)
    score = 0

    # N1: 同色连续 >= 5 个
    for r in range(size):
        run_color = modules[r][0]
        run_len = 1
        for c in range(1, size):
            if modules[r][c] == run_color:
                run_len += 1
            else:
                if run_len >= 5:
                    score += 3 + (run_len - 5)
                run_color = modules[r][c]
                run_len = 1
        if run_len >= 5:
            score += 3 + (run_len - 5)

    for c in range(size):
        run_color = modules[0][c]
        run_len = 1
        for r in range(1, size):
            if modules[r][c] == run_color:
                run_len += 1
            else:
                if run_len >= 5:
                    score += 3 + (run_len - 5)
                run_color = modules[r][c]
                run_len = 1
        if run_len >= 5:
            score += 3 + (run_len - 5)

    # N2: 2x2 同色块
    for r in range(size - 1):
        row0 = modules[r]
        row1 = modules[r + 1]
        for c in range(size - 1):
            v = row0[c]
            if v == row0[c + 1] == row1[c] == row1[c + 1]:
                score += 3

    # N3: 1:1:3:1:1 伪定位图样
    pat1 = (True, False, True, True, True, False, True, False, False, False, False)
    pat2 = (False, False, False, False, True, False, True, True, True, False, True)
    for r in range(size):
        row = modules[r]
        for c in range(size - 10):
            seg = tuple(row[c:c + 11])
            if seg == pat1 or seg == pat2:
                score += 40
    for c in range(size):
        for r in range(size - 10):
            seg = tuple(modules[r + k][c] for k in range(11))
            if seg == pat1 or seg == pat2:
                score += 40

    # N4: 深色占比偏离 50%
    dark = sum(1 for row in modules for cell in row if cell)
    percent = (dark * 100) // (size * size)
    prev_mult = (percent // 5) * 5
    next_mult = prev_mult + 5
    score += min(abs(prev_mult - 50) // 5, abs(next_mult - 50) // 5) * 10
    return score


def encode_qr_matrix(data: str, ec_level: str = "M") -> List[List[bool]]:
    """将文本/URL 编码为标准 QR Code 布尔矩阵 (True 为深色模块；长内容在 M 档超限时自动平滑降级 L 档)"""
    level = (ec_level or "M").upper()
    if level not in _EC_FORMAT_BITS:
        level = "M"
    raw_bytes = (data or "").encode("utf-8")
    try:
        ver = _select_version(len(raw_bytes), level)
    except ValueError:
        if level == "M":
            level = "L"
            ver = _select_version(len(raw_bytes), level)
        else:
            raise
    codewords = _encode_codewords(raw_bytes, ver, level)

    base_modules, is_function = _build_base_matrix(ver)
    _place_data_bits(base_modules, is_function, codewords)
    size = len(base_modules)

    best_matrix: List[List[bool]] = base_modules
    best_score = 10**9

    for mask_id in range(8):
        cand = [row[:] for row in base_modules]
        for r in range(size):
            for c in range(size):
                if not is_function[r][c] and _mask_condition(mask_id, r, c):
                    cand[r][c] = not cand[r][c]
        _write_format_bits(cand, level, mask_id)
        sc = _penalty_score(cand)
        if sc < best_score:
            best_score = sc
            best_matrix = cand

    return best_matrix


@functools.lru_cache(maxsize=32)
def render_qr_svg(
    data: str,
    ec_level: str = "M",
    quiet_zone: int = 4,
    module_size: int = 6,
) -> str:
    """渲染高对比度白底黑码 SVG 字符串（水平游程合并消除亚像素白线）"""
    matrix = encode_qr_matrix(data, ec_level=ec_level)
    n = len(matrix)
    qz = max(2, int(quiet_zone))
    ms = max(2, int(module_size))
    total_modules = n + qz * 2
    px_size = total_modules * ms

    path_cmds: List[str] = []
    for r, row in enumerate(matrix):
        y = (r + qz) * ms
        c = 0
        while c < n:
            if row[c]:
                start_c = c
                while c < n and row[c]:
                    c += 1
                run_w = (c - start_c) * ms
                x = (start_c + qz) * ms
                path_cmds.append(f"M{x} {y}h{run_w}v{ms}h-{run_w}z")
            else:
                c += 1

    path_d = "".join(path_cmds)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" '
        f'viewBox="0 0 {px_size} {px_size}" '
        f'width="{px_size}" height="{px_size}" shape-rendering="crispEdges">'
        f'<rect width="100%" height="100%" fill="#ffffff"/>'
        f'<path d="{path_d}" fill="#000000"/>'
        f'</svg>'
    )


def render_qr_svg_data_url(
    data: str,
    ec_level: str = "M",
    quiet_zone: int = 4,
    module_size: int = 6,
) -> str:
    """生成可直接绑定 <img src="..."> 的 SVG Data URL"""
    svg = render_qr_svg(data, ec_level=ec_level, quiet_zone=quiet_zone, module_size=module_size)
    b64 = base64.b64encode(svg.encode("utf-8")).decode("ascii")
    return f"data:image/svg+xml;base64,{b64}"
