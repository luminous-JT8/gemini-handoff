import fs from "node:fs";
import path from "node:path";

const TASK_ID_RE = /^[a-zA-Z0-9_-]{3,64}$/;

export function sanitizeTaskId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 64);
  if (!TASK_ID_RE.test(cleaned)) {
    throw new Error(`Invalid taskId "${raw}". Must match ${TASK_ID_RE.source}`);
  }
  return cleaned;
}

export function generateTaskId(title: string): string {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const rand = Math.random().toString(36).slice(2, 6);
  return sanitizeTaskId(`${stamp}-${slug || "task"}-${rand}`);
}

function resolveRealOrLexical(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    if (parent === target) return target;
    return path.join(resolveRealOrLexical(parent), path.basename(target));
  }
}

/**
 * Strictly validates that `targetPath` resolves inside `rootDir`.
 * Rejects path traversal (`..`), symlinks escaping the root, and out-of-workspace absolute paths.
 */
export function assertPathWithinRoot(rootDir: string, targetPath: string): string {
  const resolvedRoot = resolveRealOrLexical(path.resolve(rootDir));
  const resolvedTarget = resolveRealOrLexical(path.resolve(resolvedRoot, targetPath));
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Security violation: path "${targetPath}" escapes workspace root "${resolvedRoot}".`
    );
  }
  return resolvedTarget;
}

/**
 * Truncates a string so its UTF-8 byte length never exceeds `maxBytes`.
 */
export function truncateUtf8(
  text: string,
  maxBytes: number,
  suffix = "\n...[TRUNCATED_BY_GUARDRAIL]"
): string {
  if (maxBytes <= 0) {
    return "";
  }
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return text;
  }
  const suffixBuf = Buffer.from(suffix, "utf8");
  if (suffixBuf.byteLength >= maxBytes) {
    let end = maxBytes;
    while (end > 0 && (suffixBuf[end] & 0xc0) === 0x80) {
      end -= 1;
    }
    return suffixBuf.subarray(0, end).toString("utf8");
  }
  const budget = maxBytes - suffixBuf.byteLength;
  // Slice safely on UTF-8 character boundary
  let end = budget;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return Buffer.concat([buf.subarray(0, end), suffixBuf]).toString("utf8");
}

/**
 * Conservative token estimator supporting both CJK and ASCII text.
 * - CJK characters: ~1 token per 1.5 chars
 * - Other characters: ~1 token per 4 chars
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount++;
    }
  }
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount / 1.5 + otherCount / 4);
}

/**
 * Detects whether a buffer likely contains binary data (NUL byte check).
 */
export function isLikelyBinary(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}
