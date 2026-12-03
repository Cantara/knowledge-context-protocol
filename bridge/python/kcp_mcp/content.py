"""
File content reading for MCP resource serving.
Handles text/binary dispatch, path traversal guard, and the RFC-0018/0019
content-integrity gate (governed kinds + content_hash verification).
"""
import base64
from pathlib import Path

from .integrity import is_never_load_kind, verify_unit_content_hash
from .mapper import is_binary_mime


class ResourceNotFoundError(Exception):
    pass


class PathTraversalError(Exception):
    pass


class NeverLoadKindError(Exception):
    pass


class ContentHashMismatchError(Exception):
    pass


def read_resource_content(
    manifest_dir: Path,
    unit,
    mime: str,
) -> tuple[str, bool]:
    """
    Read a KCP knowledge unit's content from disk.

    Returns (content, is_binary) where:
    - is_binary=False: content is UTF-8 text
    - is_binary=True:  content is base64-encoded bytes

    Raises PathTraversalError if the resolved path escapes manifest_dir.
    Raises ResourceNotFoundError if the file does not exist.
    Raises NeverLoadKindError if unit.kind is in NEVER_LOAD_KINDS (RFC-0018
    S4.3a) — no manifest field overrides this.
    Raises ContentHashMismatchError if unit.content_hash no longer matches
    the file on disk (RFC-0019 S3.3) — the manifest-relocation / content-swap
    signal `kcp render` demotes to a stripped pointer for.
    """
    unit_path = unit.path
    resolved = (manifest_dir / unit_path).resolve()
    root = manifest_dir.resolve()

    try:
        resolved.relative_to(root)
    except ValueError:
        raise PathTraversalError(f"Path escapes manifest root: {unit_path!r}")

    if is_never_load_kind(unit.kind):
        raise NeverLoadKindError(
            f"Unit '{unit.id}' is kind: {unit.kind}, which is never load-eligible "
            f"(RFC-0018 S4.3a); use get_unit's metadata-only response or kcp render instead "
            f"of reading its content"
        )

    if not resolved.exists():
        raise ResourceNotFoundError(f"Resource not found: {unit_path}")

    verification = verify_unit_content_hash(unit, resolved)
    if verification.status == "mismatch":
        observed = verification.observed[:12] + "…" if verification.observed else "unreadable"
        raise ContentHashMismatchError(
            f"Unit '{unit.id}' content does not match its signed content_hash "
            f"({verification.algorithm}: expected {verification.expected[:12]}…, "
            f"observed {observed}); refusing to serve possibly-tampered content (RFC-0019 S3.3)"
        )

    if is_binary_mime(mime):
        data = resolved.read_bytes()
        return base64.b64encode(data).decode("ascii"), True
    else:
        return resolved.read_text(encoding="utf-8"), False
