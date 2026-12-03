// File content reading for MCP resource responses
// Handles text vs binary dispatch and path traversal guard.

import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import type { KnowledgeUnit } from "./model.js";
import { isBinaryMime, resolveMimeType } from "./mapper.js";
import { isNeverLoadKind, verifyUnitContentHash } from "./integrity.js";

export interface TextContent {
  type: "text";
  uri: string;
  mimeType: string;
  text: string;
}

export interface BlobContent {
  type: "blob";
  uri: string;
  mimeType: string;
  blob: string; // base64-encoded
}

export type ResourceContent = TextContent | BlobContent;

/**
 * Read the content of a KCP knowledge unit from disk.
 * Returns TextContent for text MIME types, BlobContent (base64) for binary.
 *
 * Throws if the path escapes the manifest root or the file does not exist.
 */
export function readUnitContent(
  manifestDir: string,
  unit: KnowledgeUnit,
  resourceUri: string
): ResourceContent {
  const manifestRoot = resolve(manifestDir);
  const resolved = resolve(join(manifestRoot, unit.path));

  // Security: reject path traversal
  if (!resolved.startsWith(manifestRoot + "/") && resolved !== manifestRoot) {
    throw new Error(`Path traversal rejected for unit '${unit.id}'`);
  }

  // RFC-0018 §4.3a / §16.3 C4: kind: skill/service/executable are never
  // load-eligible — `kcp render` enforces this unconditionally and so does
  // every bridge that serves a unit's raw content. No manifest field
  // overrides it (there is no grant mechanism for NEVER_LOAD_KINDS).
  if (isNeverLoadKind(unit.kind)) {
    throw new Error(
      `Unit '${unit.id}' is kind: ${unit.kind}, which is never load-eligible (RFC-0018 §4.3a); ` +
        `use get_unit's metadata-only response or kcp render instead of reading its content`
    );
  }

  // RFC-0019 §3.3 (C11): a content_hash that no longer matches the bytes on
  // disk is the manifest-relocation / content-swap signal — refuse to serve
  // rather than hand an agent content the signed manifest no longer vouches for.
  const verification = verifyUnitContentHash(manifestRoot, unit, resolved);
  if (verification.status === "mismatch") {
    throw new Error(
      `Unit '${unit.id}' content does not match its signed content_hash ` +
        `(${verification.algorithm}: expected ${verification.expected.slice(0, 12)}…, ` +
        `observed ${verification.observed ? verification.observed.slice(0, 12) + "…" : "unreadable"}); ` +
        `refusing to serve possibly-tampered content (RFC-0019 §3.3)`
    );
  }

  const mime = resolveMimeType(unit);

  if (isBinaryMime(mime)) {
    const data = readFileSync(resolved);
    return {
      type: "blob",
      uri: resourceUri,
      mimeType: mime,
      blob: data.toString("base64"),
    };
  } else {
    const text = readFileSync(resolved, "utf-8");
    return {
      type: "text",
      uri: resourceUri,
      mimeType: mime,
      text,
    };
  }
}
