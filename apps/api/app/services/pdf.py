"""Pure-Python PDF validation, bounded text extraction, and minimal PDF fixture builder.

Security guarantees (`SECURITY.md`):
- Uploaded PDFs are untrusted binary data.
- Zero backtracking/quadratic regexes on untrusted PDF bytes (linear `bytes.find` scanning only).
- ToUnicode CMap keys (<= 4 B) and values (<= 8 chars) and output text use strict running budgets.
- Decompressed FlateDecode streams are bounded to prevent zip-bomb / decompression DoS.
- `extract_pdf_text_isolated()` executes extraction in a separate subprocess with a hard kill timeout
  so crafted PDFs can never block the FastAPI event loop.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import zlib
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

MAX_EXTRACTED_TEXT_CHARS = 12_000
MAX_PDF_BYTES_TO_SCAN = 20 * 1024 * 1024  # 20 MB (matches upload limit)
MAX_DECOMPRESSED_STREAM_BYTES = 2 * 1024 * 1024  # 2 MB per stream
MAX_TOTAL_DECOMPRESSED_BYTES = 8 * 1024 * 1024  # 8 MB across all streams
MAX_STREAMS_TO_SCAN = 256
MAX_BT_BLOCKS_PER_STREAM = 4096
MAX_CMAP_ENTRIES = 4096
MAX_CMAP_KEY_BYTES = 4
MAX_CMAP_VAL_CHARS = 8
MAX_CMAP_VAL_HEX_DIGITS = MAX_CMAP_VAL_CHARS * 4  # UTF-16BE: 4 hex digits per BMP code unit
MAX_TOKEN_BYTES = 16_384
PDF_SUBPROCESS_TIMEOUT_S = 5.0

_PDF_DELIMITERS: frozenset[int] = frozenset(b" \t\r\n\x0c\x00()<>[]{}/%")
_HEX_DIGITS: frozenset[int] = frozenset(b"0123456789abcdefABCDEF")
_WS_BYTES: frozenset[int] = frozenset(b" \t\r\n\x0c\x00")


@dataclass(frozen=True)
class PdfExtractionResult:
    """Result of validating and extracting bounded text from a PDF byte payload."""

    is_valid_pdf: bool
    text: str
    truncated: bool = False
    error: str | None = None


def is_valid_pdf_bytes(data: bytes) -> bool:
    """Return True if `data` contains a standard `%PDF-` header near the start."""
    if not isinstance(data, (bytes, bytearray)) or len(data) < 8:
        return False
    return b"%PDF-" in bytes(data[:1024])


def _is_boundary(buf: bytes, idx: int) -> bool:
    """Return True if `idx` is out of range or a PDF delimiter/whitespace byte."""
    if idx < 0 or idx >= len(buf):
        return True
    return buf[idx] in _PDF_DELIMITERS


def _decompress_bounded(raw: bytes, max_out: int) -> bytes | None:
    """Safely zlib-decompress `raw` with a strict output byte cap (zip-bomb protection)."""
    if max_out <= 0:
        return None
    for wbits in (zlib.MAX_WBITS, -zlib.MAX_WBITS):
        try:
            decomp = zlib.decompressobj(wbits)
            out = decomp.decompress(raw, max_out)
            if out:
                return out
        except zlib.error:
            continue
    return None


def _iter_pdf_streams(bounded: bytes) -> Iterator[tuple[bytes, bytes]]:
    """Linear O(n) `bytes.find` scanner for PDF `<<...>> stream ... endstream` objects."""
    n = len(bounded)
    pos = 0
    found = 0
    stream_tok = b"stream"
    end_tok = b"endstream"

    while pos < n and found < MAX_STREAMS_TO_SCAN:
        s_idx = bounded.find(stream_tok, pos)
        if s_idx == -1:
            break
        # Reject `endstream` or identifiers containing `stream`
        if not _is_boundary(bounded, s_idx - 1):
            pos = s_idx + 6
            continue
        after_s = s_idx + 6
        if after_s >= n:
            break
        if bounded[after_s] == 0x0D and after_s + 1 < n and bounded[after_s + 1] == 0x0A:
            body_start = after_s + 2
        elif bounded[after_s] == 0x0A:
            body_start = after_s + 1
        elif bounded[after_s] == 0x0D:
            body_start = after_s + 1
        else:
            pos = after_s
            continue

        e_idx = bounded.find(end_tok, body_start)
        if e_idx == -1:
            # Missing closing `endstream`: bail out immediately (no quadratic rescanning).
            break

        # Look back up to 4096 bytes for the preceding dictionary `<< ... >>` header.
        hdr_window_start = max(0, s_idx - 4096)
        hdr_end = bounded.rfind(b">>", hdr_window_start, s_idx)
        header = b""
        if hdr_end != -1:
            hdr_start = bounded.rfind(b"<<", hdr_window_start, hdr_end)
            if hdr_start != -1:
                header = bounded[hdr_start : hdr_end + 2]

        body_end = e_idx
        while body_end > body_start and bounded[body_end - 1] in (0x0A, 0x0D):
            body_end -= 1

        yield header, bounded[body_start:body_end]
        found += 1
        pos = e_idx + len(end_tok)


def _iter_delimited_blocks(stream: bytes, open_tok: bytes, close_tok: bytes, *, max_blocks: int) -> Iterator[bytes]:
    """Linear O(n) `bytes.find` scanner for `open_tok ... close_tok` pairs; bails on missing close."""
    n = len(stream)
    open_len = len(open_tok)
    close_len = len(close_tok)
    pos = 0
    count = 0

    while pos < n and count < max_blocks:
        start = stream.find(open_tok, pos)
        if start == -1:
            break
        if not (_is_boundary(stream, start - 1) and _is_boundary(stream, start + open_len)):
            pos = start + open_len
            continue

        search_from = start + open_len
        end = -1
        while search_from < n:
            cand = stream.find(close_tok, search_from)
            if cand == -1:
                break
            if _is_boundary(stream, cand - 1) and _is_boundary(stream, cand + close_len):
                end = cand
                break
            search_from = cand + close_len

        if end == -1:
            # Closing token absent: bail out immediately so repeated opening tokens are O(n).
            break

        yield stream[start + open_len : end]
        count += 1
        pos = end + close_len


def _read_next_hex_token(buf: bytes, start: int, *, max_hex_bytes: int = 128) -> tuple[bytes | None, int]:
    """Read the next `<hex>` token linearly starting at or after `start`."""
    n = len(buf)
    lt = buf.find(b"<", start)
    if lt == -1:
        return None, n
    gt = buf.find(b">", lt + 1)
    if gt == -1:
        return None, n
    raw = buf[lt + 1 : gt]
    if len(raw) > max_hex_bytes:
        return b"", gt + 1
    cleaned = bytes(b for b in raw if b in _HEX_DIGITS)
    return cleaned, gt + 1


def _decode_cmap_value(dst_hex: bytes) -> str:
    """Decode a bounded ToUnicode target hex string into at most `MAX_CMAP_VAL_CHARS` characters."""
    if not dst_hex or len(dst_hex) > MAX_CMAP_VAL_HEX_DIGITS:
        return ""
    if len(dst_hex) % 2 == 1:
        dst_hex += b"0"
    try:
        raw = bytes.fromhex(dst_hex.decode("ascii"))
    except ValueError:
        return ""
    if len(raw) == 1:
        val = raw.decode("latin-1", errors="ignore")
    else:
        val = raw.decode("utf-16-be", errors="ignore")
    return val[:MAX_CMAP_VAL_CHARS]


def _parse_tounicode_cmaps(streams: list[bytes]) -> dict[bytes, str]:
    """Extract bounded glyph-code -> Unicode mappings from ToUnicode CMap streams (O(n), memory-capped)."""
    cmap: dict[bytes, str] = {}
    for stream in streams:
        if len(cmap) >= MAX_CMAP_ENTRIES:
            break
        if b"beginbfchar" in stream:
            for block in _iter_delimited_blocks(stream, b"beginbfchar", b"endbfchar", max_blocks=128):
                pos = 0
                blen = len(block)
                while pos < blen and len(cmap) < MAX_CMAP_ENTRIES:
                    src_hex, pos = _read_next_hex_token(block, pos, max_hex_bytes=64)
                    if src_hex is None:
                        break
                    dst_hex, pos = _read_next_hex_token(block, pos, max_hex_bytes=MAX_CMAP_VAL_HEX_DIGITS + 16)
                    if dst_hex is None:
                        break
                    if not src_hex or len(src_hex) > MAX_CMAP_KEY_BYTES * 2:
                        continue
                    if len(src_hex) % 2 == 1:
                        src_hex = b"0" + src_hex
                    try:
                        src = bytes.fromhex(src_hex.decode("ascii"))
                    except ValueError:
                        continue
                    if not (1 <= len(src) <= MAX_CMAP_KEY_BYTES):
                        continue
                    dst = _decode_cmap_value(dst_hex)
                    if dst:
                        cmap[src] = dst

        if b"beginbfrange" in stream and len(cmap) < MAX_CMAP_ENTRIES:
            for block in _iter_delimited_blocks(stream, b"beginbfrange", b"endbfrange", max_blocks=128):
                pos = 0
                blen = len(block)
                while pos < blen and len(cmap) < MAX_CMAP_ENTRIES:
                    start_h, pos = _read_next_hex_token(block, pos, max_hex_bytes=64)
                    if start_h is None:
                        break
                    end_h, pos = _read_next_hex_token(block, pos, max_hex_bytes=64)
                    if end_h is None:
                        break
                    while pos < blen and block[pos] in _WS_BYTES:
                        pos += 1
                    if pos >= blen:
                        break

                    valid_bounds = (
                        bool(start_h)
                        and bool(end_h)
                        and len(start_h) <= MAX_CMAP_KEY_BYTES * 2
                        and len(end_h) <= MAX_CMAP_KEY_BYTES * 2
                    )
                    if block[pos] == ord("["):
                        arr_end = block.find(b"]", pos + 1)
                        if arr_end == -1:
                            break
                        arr_slice = block[pos + 1 : arr_end]
                        pos = arr_end + 1
                        if not valid_bounds:
                            continue
                        try:
                            start_i = int(start_h, 16)
                            end_i = int(end_h, 16)
                        except ValueError:
                            continue
                        if end_i < start_i or (end_i - start_i) > 256:
                            continue
                        src_len = max(1, min(MAX_CMAP_KEY_BYTES, (len(start_h) + 1) // 2))
                        a_pos = 0
                        offset = 0
                        span = end_i - start_i + 1
                        while a_pos < len(arr_slice) and offset < span and len(cmap) < MAX_CMAP_ENTRIES:
                            tgt_h, a_pos = _read_next_hex_token(
                                arr_slice, a_pos, max_hex_bytes=MAX_CMAP_VAL_HEX_DIGITS + 16
                            )
                            if tgt_h is None:
                                break
                            ch = _decode_cmap_value(tgt_h)
                            if ch:
                                try:
                                    src_b = (start_i + offset).to_bytes(src_len, "big")
                                    cmap[src_b] = ch
                                except OverflowError:
                                    break
                            offset += 1
                    elif block[pos] == ord("<"):
                        dst_h, pos = _read_next_hex_token(block, pos, max_hex_bytes=MAX_CMAP_VAL_HEX_DIGITS + 16)
                        if dst_h is None or not valid_bounds or not dst_h or len(dst_h) > MAX_CMAP_VAL_HEX_DIGITS:
                            continue
                        try:
                            start_i = int(start_h, 16)
                            end_i = int(end_h, 16)
                            dst_i = int(dst_h, 16)
                        except ValueError:
                            continue
                        if end_i < start_i or (end_i - start_i) > 256:
                            continue
                        src_len = max(1, min(MAX_CMAP_KEY_BYTES, (len(start_h) + 1) // 2))
                        dst_len = max(2, min(MAX_CMAP_VAL_CHARS * 2, (len(dst_h) + 1) // 2))
                        for offset in range(end_i - start_i + 1):
                            if len(cmap) >= MAX_CMAP_ENTRIES:
                                break
                            try:
                                src_b = (start_i + offset).to_bytes(src_len, "big")
                                dst_b = (dst_i + offset).to_bytes(dst_len, "big")
                            except OverflowError:
                                break
                            ch = dst_b.decode("utf-16-be", errors="ignore")[:MAX_CMAP_VAL_CHARS]
                            if ch:
                                cmap[src_b] = ch
                    else:
                        pos += 1
    return cmap


def _decode_pdf_literal(raw: bytes, *, max_out_chars: int) -> str:
    """Decode a PDF literal string `(...)` body with standard escape sequences and a strict char cap."""
    if max_out_chars <= 0 or not raw:
        return ""
    bounded_raw = raw[: min(len(raw), max(MAX_TOKEN_BYTES, max_out_chars * 4))]
    out = bytearray()
    max_bytes = max_out_chars * 4 + 4
    i = 0
    n = len(bounded_raw)
    while i < n and len(out) < max_bytes:
        ch = bounded_raw[i]
        if ch == 0x5C and i + 1 < n:  # backslash
            nxt = bounded_raw[i + 1]
            if nxt in (0x0A, 0x0D):  # line continuation
                i += 2
                if nxt == 0x0D and i < n and bounded_raw[i] == 0x0A:
                    i += 1
                continue
            escapes = {
                ord("n"): 0x0A,
                ord("r"): 0x0D,
                ord("t"): 0x09,
                ord("b"): 0x08,
                ord("f"): 0x0C,
                ord("("): ord("("),
                ord(")"): ord(")"),
                ord("\\"): ord("\\"),
            }
            if nxt in escapes:
                out.append(escapes[nxt])
                i += 2
                continue
            if 0x30 <= nxt <= 0x37:  # octal \ddd
                oct_digits = bytes([nxt])
                j = i + 2
                while j < min(n, i + 4) and 0x30 <= bounded_raw[j] <= 0x37:
                    oct_digits += bytes([bounded_raw[j]])
                    j += 1
                out.append(int(oct_digits, 8) & 0xFF)
                i = j
                continue
            out.append(nxt)
            i += 2
            continue
        out.append(ch)
        i += 1

    if out.startswith(b"\xfe\xff"):
        decoded = out[2:].decode("utf-16-be", errors="ignore")
    elif out.startswith(b"\xff\xfe"):
        decoded = out[2:].decode("utf-16-le", errors="ignore")
    else:
        try:
            decoded = out.decode("utf-8")
        except UnicodeDecodeError:
            decoded = out.decode("latin-1", errors="ignore")
    return decoded[:max_out_chars]


def _decode_pdf_hex(hex_bytes: bytes, cmap: dict[bytes, str], *, max_out_chars: int) -> str:
    """Decode a PDF hex string `<...>` using bounded ToUnicode CMap with a running output char cap."""
    if max_out_chars <= 0 or not hex_bytes:
        return ""
    # Bound input bytes before allocating hex/decoded buffers (prevents CMap amplification).
    scan_limit = min(len(hex_bytes), max(MAX_TOKEN_BYTES, max_out_chars * 8))
    cleaned_buf = bytearray()
    max_hex_needed = max_out_chars * 8 + 8
    for b in hex_bytes[:scan_limit]:
        if b in _HEX_DIGITS:
            cleaned_buf.append(b)
            if len(cleaned_buf) >= max_hex_needed:
                break
    if not cleaned_buf:
        return ""
    if len(cleaned_buf) % 2 == 1:
        cleaned_buf.append(ord("0"))
    try:
        raw = bytes.fromhex(cleaned_buf.decode("ascii"))
    except ValueError:
        return ""

    if cmap:
        parts: list[str] = []
        emitted = 0
        i = 0
        matched = False
        rlen = len(raw)
        while i < rlen and emitted < max_out_chars:
            val: str | None = None
            step = 1
            for klen in (4, 3, 2, 1):
                if i + klen <= rlen:
                    cand = cmap.get(raw[i : i + klen])
                    if cand is not None:
                        val = cand
                        step = klen
                        break
            if val is not None:
                take = val[: max_out_chars - emitted]
                parts.append(take)
                emitted += len(take)
                matched = True
                i += step
            else:
                i += 1
        if matched:
            return "".join(parts)

    if raw.startswith(b"\xfe\xff"):
        return raw[2 : 2 + max_out_chars * 2].decode("utf-16-be", errors="ignore")[:max_out_chars]
    if len(raw) >= 2 and len(raw) % 2 == 0 and raw[0] == 0:
        return raw[: max_out_chars * 2].decode("utf-16-be", errors="ignore")[:max_out_chars]
    return raw[:max_out_chars].decode("latin-1", errors="ignore")[:max_out_chars]


def _extract_text_from_content_stream(
    stream: bytes,
    cmap: dict[bytes, str],
    *,
    max_out_chars: int,
) -> tuple[list[str], int, bool]:
    """Pull readable strings from `BT ... ET` blocks with a strict running char budget (O(n))."""
    if max_out_chars <= 0:
        return [], 0, True

    fragments: list[str] = []
    emitted = 0
    hit_limit = False

    for bt_block in _iter_delimited_blocks(stream, b"BT", b"ET", max_blocks=MAX_BT_BLOCKS_PER_STREAM):
        if emitted >= max_out_chars:
            hit_limit = True
            break
        n = len(bt_block)
        i = 0
        line_chunks: list[str] = []
        while i < n and emitted < max_out_chars:
            ch = bt_block[i]
            if ch == ord("("):
                # Read balanced PDF literal string
                depth = 1
                j = i + 1
                while j < n and depth > 0:
                    c = bt_block[j]
                    if c == 0x5C and j + 1 < n:
                        j += 2
                        continue
                    if c == ord("("):
                        depth += 1
                    elif c == ord(")"):
                        depth -= 1
                    j += 1
                lit = _decode_pdf_literal(
                    bt_block[i + 1 : max(i + 1, j - 1)],
                    max_out_chars=max_out_chars - emitted,
                )
                if lit:
                    line_chunks.append(lit)
                    emitted += len(lit)
                i = j
                continue
            if ch == ord("<") and (i + 1 >= n or bt_block[i + 1] != ord("<")):
                end = bt_block.find(b">", i + 1)
                if end == -1:
                    break
                decoded = _decode_pdf_hex(
                    bt_block[i + 1 : end],
                    cmap,
                    max_out_chars=max_out_chars - emitted,
                )
                if decoded:
                    line_chunks.append(decoded)
                    emitted += len(decoded)
                i = end + 1
                continue
            # Line break / positioning operators (`T*`, `Td`, `TD`, `Tm`)
            if ch == ord("T") and i + 1 < n and bt_block[i + 1] in (ord("*"), ord("d"), ord("D"), ord("m")):
                if line_chunks:
                    line_chunks.append("\n")
                    emitted += 1
                i += 2
                continue
            i += 1
        if emitted >= max_out_chars:
            hit_limit = True
        joined = "".join(line_chunks).strip()
        if joined:
            fragments.append(joined)
    return fragments, emitted, hit_limit


def _clean_extracted_text(raw_text: str) -> str:
    """Linear O(n) control-character stripping and whitespace normalization."""
    out: list[str] = []
    prev_space = False
    nl_run = 0
    for ch in raw_text:
        code = ord(ch)
        if ch == "\n":
            if nl_run < 2:
                out.append("\n")
                nl_run += 1
            prev_space = False
            continue
        if ch in (" ", "\t") or (code < 0x20 and ch != "\n") or (0x7F <= code <= 0x9F):
            if not prev_space and nl_run == 0:
                out.append(" ")
                prev_space = True
            continue
        out.append(ch)
        prev_space = False
        nl_run = 0
    return "".join(out).strip()


def extract_pdf_text(
    data: bytes,
    *,
    max_chars: int = MAX_EXTRACTED_TEXT_CHARS,
) -> PdfExtractionResult:
    """Validate PDF bytes and extract bounded, sanitized plain text (pure Python, O(n), memory-bounded)."""
    if not is_valid_pdf_bytes(data):
        return PdfExtractionResult(
            is_valid_pdf=False,
            text="",
            truncated=False,
            error="Not a valid PDF file (missing %PDF- header).",
        )

    bounded = bytes(data[:MAX_PDF_BYTES_TO_SCAN])
    decoded_streams: list[bytes] = []
    total_decompressed = 0

    for header, body in _iter_pdf_streams(bounded):
        if total_decompressed >= MAX_TOTAL_DECOMPRESSED_BYTES:
            break
        if not body:
            continue
        is_flate = b"FlateDecode" in header or b"/Fl " in header
        stream_bytes: bytes | None = None
        if is_flate:
            remaining = MAX_TOTAL_DECOMPRESSED_BYTES - total_decompressed
            stream_bytes = _decompress_bounded(body.strip(b"\r\n"), min(MAX_DECOMPRESSED_STREAM_BYTES, remaining))
        elif b"DCTDecode" in header or b"JPXDecode" in header or b"CCITTFaxDecode" in header:
            continue
        else:
            stream_bytes = body[:MAX_DECOMPRESSED_STREAM_BYTES]
            if b"BT" not in stream_bytes and stream_bytes[:1] in (b"\x78",):
                remaining = MAX_TOTAL_DECOMPRESSED_BYTES - total_decompressed
                maybe = _decompress_bounded(body.strip(b"\r\n"), min(MAX_DECOMPRESSED_STREAM_BYTES, remaining))
                if maybe:
                    stream_bytes = maybe
        if stream_bytes:
            total_decompressed += len(stream_bytes)
            decoded_streams.append(stream_bytes)

    cmap = _parse_tounicode_cmaps(decoded_streams)

    # Running char budget across all content streams (with +256 slack for whitespace collapsing).
    effective_cap = max(1, int(max_chars)) if max_chars > 0 else MAX_EXTRACTED_TEXT_CHARS
    running_budget = effective_cap + 256
    chunks: list[str] = []
    hit_limit = False
    for stream in decoded_streams:
        if running_budget <= 0:
            hit_limit = True
            break
        if b"BT" in stream:
            stream_chunks, used, stream_hit = _extract_text_from_content_stream(
                stream,
                cmap,
                max_out_chars=running_budget,
            )
            chunks.extend(stream_chunks)
            running_budget -= used
            if stream_hit:
                hit_limit = True

    cleaned = _clean_extracted_text("\n".join(chunks))
    truncated = hit_limit
    if max_chars > 0 and len(cleaned) > max_chars:
        cleaned = cleaned[:max_chars].rstrip()
        truncated = True

    return PdfExtractionResult(is_valid_pdf=True, text=cleaned, truncated=truncated)


def _minimal_subprocess_env(api_root: Path) -> dict[str, str]:
    """Build a secret-free minimal environment for the untrusted PDF extraction child process."""
    env: dict[str, str] = {
        "PATH": os.environ.get("PATH", ""),
        "PYTHONPATH": str(api_root),
        "PYTHONNOUSERSITE": "1",
        "PYTHONUTF8": "1",
    }
    for key in ("LANG", "LC_ALL", "SYSTEMROOT", "TMPDIR", "TEMP", "TMP"):
        val = os.environ.get(key)
        if val:
            env[key] = val
    return env


async def extract_pdf_text_isolated(
    data: bytes,
    *,
    max_chars: int = MAX_EXTRACTED_TEXT_CHARS,
    timeout_s: float = PDF_SUBPROCESS_TIMEOUT_S,
) -> PdfExtractionResult:
    """Run PDF text extraction in an isolated subprocess with minimal env and hard kill timeout."""
    if not is_valid_pdf_bytes(data):
        return PdfExtractionResult(
            is_valid_pdf=False,
            text="",
            truncated=False,
            error="Not a valid PDF file (missing %PDF- header).",
        )

    from app.core.config import API_ROOT

    env = _minimal_subprocess_env(API_ROOT)

    proc = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "app.services.pdf",
        str(int(max_chars)),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        cwd=str(API_ROOT),
        env=env,
    )
    bounded = bytes(data[:MAX_PDF_BYTES_TO_SCAN])
    try:
        stdout_b, _stderr_b = await asyncio.wait_for(proc.communicate(bounded), timeout=timeout_s)
    except asyncio.TimeoutError:
        return PdfExtractionResult(
            is_valid_pdf=False,
            text="",
            truncated=False,
            error=f"PDF text extraction timed out after {timeout_s:g}s.",
        )
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            try:
                await proc.wait()
            except BaseException:
                pass

    if proc.returncode != 0 or not stdout_b:
        return PdfExtractionResult(
            is_valid_pdf=False,
            text="",
            truncated=False,
            error="PDF text extraction subprocess failed.",
        )

    try:
        parsed = json.loads(stdout_b.decode("utf-8"))
        return PdfExtractionResult(
            is_valid_pdf=bool(parsed.get("is_valid_pdf", False)),
            text=str(parsed.get("text") or ""),
            truncated=bool(parsed.get("truncated", False)),
            error=str(parsed["error"]) if parsed.get("error") else None,
        )
    except (ValueError, TypeError):
        return PdfExtractionResult(
            is_valid_pdf=False,
            text="",
            truncated=False,
            error="PDF text extraction returned invalid JSON.",
        )


def _pdf_escape(text: str) -> bytes:
    """Escape a single ASCII/Latin-1 line for a PDF literal string `(...)`."""
    safe = text.encode("latin-1", errors="replace")
    return safe.replace(b"\\", b"\\\\").replace(b"(", b"\\(").replace(b")", b"\\)")


def build_simple_pdf(text: str, *, title: str = "Document", compress: bool = True) -> bytes:
    """Create a valid, multi-page PDF document from plain text (for tests and live checks)."""
    lines: list[str] = []
    for para in (text or "").replace("\r\n", "\n").split("\n"):
        para = para.rstrip()
        if not para:
            lines.append("")
            continue
        while len(para) > 86:
            split_at = para.rfind(" ", 0, 86)
            if split_at <= 20:
                split_at = 86
            lines.append(para[:split_at].rstrip())
            para = para[split_at:].lstrip()
        lines.append(para)

    lines_per_page = 48
    pages_lines = [
        lines[i : i + lines_per_page] for i in range(0, max(1, len(lines)), lines_per_page)
    ] or [[""]]

    objects: list[bytes] = []

    def _add_obj(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    _add_obj(b"")  # obj 1: Catalog
    _add_obj(b"")  # obj 2: Pages
    font_id = _add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")

    page_ids: list[int] = []
    for page_chunk in pages_lines:
        ops = [b"BT", b"/F1 10 Tf", b"48 750 Td", b"14 TL"]
        for line in page_chunk:
            ops.append(b"(" + _pdf_escape(line) + b") Tj T*")
        ops.append(b"ET")
        stream_data = b"\n".join(ops)
        if compress:
            payload = zlib.compress(stream_data)
            content_body = (
                f"<< /Length {len(payload)} /Filter /FlateDecode >>\nstream\n".encode("ascii")
                + payload
                + b"\nendstream"
            )
        else:
            content_body = (
                f"<< /Length {len(stream_data)} >>\nstream\n".encode("ascii")
                + stream_data
                + b"\nendstream"
            )
        content_id = _add_obj(content_body)
        page_id = _add_obj(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {content_id} 0 R >>".encode("ascii")
        )
        page_ids.append(page_id)

    kids = " ".join(f"{pid} 0 R" for pid in page_ids)
    objects[0] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objects[1] = f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode("ascii")
    info_id = _add_obj(b"<< /Title (" + _pdf_escape(title[:120]) + b") >>")

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: list[int] = [0]
    for obj_num, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out.extend(f"{obj_num} 0 obj\n".encode("ascii"))
        out.extend(body)
        out.extend(b"\nendobj\n")

    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    out.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R /Info {info_id} 0 R >>\n"
        f"startxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    )
    return bytes(out)


def _cli_main() -> None:
    max_chars = MAX_EXTRACTED_TEXT_CHARS
    if len(sys.argv) >= 2:
        try:
            max_chars = max(1, min(MAX_EXTRACTED_TEXT_CHARS * 4, int(sys.argv[1])))
        except ValueError:
            max_chars = MAX_EXTRACTED_TEXT_CHARS
    raw = sys.stdin.buffer.read(MAX_PDF_BYTES_TO_SCAN)
    res = extract_pdf_text(raw, max_chars=max_chars)
    sys.stdout.write(
        json.dumps(
            {
                "is_valid_pdf": res.is_valid_pdf,
                "text": res.text,
                "truncated": res.truncated,
                "error": res.error,
            },
            ensure_ascii=False,
        )
    )
    sys.stdout.flush()


if __name__ == "__main__":
    _cli_main()
