import type { ParsedPageScript, SubtitleCue } from '../types/manga';

const RTL_REGEX = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF\u0590-\u05FF]/;

export function isRtlText(text: string): boolean {
  return RTL_REGEX.test(text);
}

/**
 * Parses a pasted filename list such as:
 * <files names
 * • Berserk - 001 (v01) - p010.jpg
 * • Berserk - 001 (v01) - p005.jpg
 * />
 * Preserves the exact order supplied by the user.
 */
export function parseFileNameList(raw: string): string[] {
  const cleaned = raw
    .replace(/^\s*<\s*files\s+names\b[^\n>]*>?/gim, '')
    .replace(/<\/\s*files\s*>\s*$/gim, '')
    .replace(/^\s*\/\s*>\s*$/gim, '')
    .replace(/\s*\/\s*>\s*$/g, '');

  const lines = cleaned.split(/\r?\n/);
  const result: string[] = [];

  for (const line of lines) {
    const stripped = line
      .trim()
      .replace(/^[•●▪▫\-–—*]+\s*/, '')
      .replace(/^\d+[\.)]\s+/, '')
      .replace(/^["'`]|["'`]$/g, '')
      .trim();
    if (stripped.length > 0) {
      result.push(stripped);
    }
  }

  return result;
}

function stripExt(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(0, idx) : name;
}

function extractTrailingNumberToken(name: string): string | null {
  const base = stripExt(name);
  const match = base.match(/(?:^|[^0-9])p?0*(\d{1,4})$/i);
  return match ? match[1] : null;
}

export interface MatchOrderResult<T extends { name: string }> {
  ordered: T[];
  unmatchedNames: string[];
  unusedFiles: T[];
}

/**
 * Matches uploaded image files against a user-supplied filename order list.
 * Supports exact matches, extension-agnostic matches, and fallback numeric token matches.
 * Strictly preserves the user's pasted order rather than sorting alphabetically.
 */
export function matchFilesToOrderList<T extends { name: string }>(
  files: T[],
  orderList: string[]
): MatchOrderResult<T> {
  const remaining = [...files];
  const ordered: T[] = [];
  const unmatchedNames: string[] = [];

  for (const targetRaw of orderList) {
    const targetLower = targetRaw.toLowerCase();
    const targetBase = stripExt(targetLower);

    // 1. Exact filename match
    let idx = remaining.findIndex((f) => f.name.toLowerCase() === targetLower);

    // 2. Basename without extension match
    if (idx === -1) {
      idx = remaining.findIndex((f) => stripExt(f.name.toLowerCase()) === targetBase);
    }

    // 3. Unique trailing page-number token match (e.g. p010 -> *p010.png)
    if (idx === -1) {
      const token = extractTrailingNumberToken(targetLower);
      if (token) {
        const candidates = remaining
          .map((f, i) => ({ i, token: extractTrailingNumberToken(f.name.toLowerCase()) }))
          .filter((c) => c.token === token);
        if (candidates.length === 1) {
          idx = candidates[0].i;
        }
      }
    }

    if (idx !== -1) {
      ordered.push(remaining[idx]);
      remaining.splice(idx, 1);
    } else {
      unmatchedNames.push(targetRaw);
    }
  }

  return {
    ordered,
    unmatchedNames,
    unusedFiles: remaining,
  };
}

/**
 * Parses a pasted narration script supporting formats like:
 * <substitute
 * [Page 01]
 * line 1
 * line 2
 * [Page 02]
 * ...
 * />
 * Also accepts `Page 1:`, `P1`, `#1`, or blank-line-separated paragraphs.
 */
export function parseSubtitleScript(raw: string): ParsedPageScript[] {
  const cleaned = raw
    .replace(/^\s*<\s*substitute\b[^\n>]*>?/gim, '')
    .replace(/<\/\s*substitute\s*>\s*$/gim, '')
    .replace(/^\s*\/\s*>\s*$/gim, '')
    .replace(/\s*\/\s*>\s*$/g, '')
    .trim();

  if (!cleaned) return [];

  const lines = cleaned.split(/\r?\n/);
  const pages: ParsedPageScript[] = [];
  let current: ParsedPageScript | null = null;
  let sawExplicitHeader = false;

  const headerRegex = /^(?:\[\s*(?:page|p|صفحة)?\s*#?\s*(\d+)(?:\s*[-–—]\s*\d+)?\s*\]|(?:page|صفحة)\s*#?\s*(\d+)(?:\s*[-–—]\s*\d+)?\s*[:\-]?|#(\d+)\s*)$/i;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (!sawExplicitHeader && current && current.lines.length > 0) {
        current = null;
      }
      continue;
    }

    const match = trimmed.match(headerRegex);
    if (match) {
      sawExplicitHeader = true;
      const num = parseInt(match[1] || match[2] || match[3], 10);
      current = {
        pageNumber: num,
        lines: [],
        isRtl: false,
      };
      pages.push(current);
      continue;
    }

    if (!current) {
      current = {
        pageNumber: pages.length + 1,
        lines: [],
        isRtl: false,
      };
      pages.push(current);
    }

    current.lines.push(trimmed);
    if (isRtlText(trimmed)) {
      current.isRtl = true;
    }
  }

  return pages.filter((p) => p.lines.length > 0);
}

export function formatSrtTimestamp(sec: number): string {
  const clamped = Math.max(0, sec);
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = Math.floor(clamped % 60);
  const ms = Math.round((clamped - Math.floor(clamped)) * 1000);

  const hh = String(hours).padStart(2, '0');
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  const mmm = String(ms === 1000 ? 999 : ms).padStart(3, '0');
  return `${hh}:${mm}:${ss},${mmm}`;
}

export function formatTimecode(sec: number): string {
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const secs = Math.floor(clamped % 60);
  const tenths = Math.floor((clamped - Math.floor(clamped)) * 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

export function exportToSrt(cues: SubtitleCue[]): string {
  return cues
    .map((cue, index) => {
      const start = formatSrtTimestamp(cue.startSec);
      const end = formatSrtTimestamp(Math.max(cue.startSec + 0.1, cue.endSec));
      return `${index + 1}\n${start} --> ${end}\n${cue.text}\n`;
    })
    .join('\n');
}

/**
 * Returns true when scriptRaw contains valid parsed blocks that have not yet been
 * applied to the active subtitle cues (e.g. cues are empty or belong to an earlier script).
 */
export function hasUnappliedScriptChanges(
  scriptRaw: string,
  cues: SubtitleCue[]
): boolean {
  const parsed = parseSubtitleScript(scriptRaw);
  if (parsed.length === 0) return false;
  if (cues.length === 0) return true;

  const parsedLines = new Set<string>();
  for (const blk of parsed) {
    for (const line of blk.lines) {
      const t = line.trim();
      if (t) parsedLines.add(t);
    }
  }
  if (parsedLines.size === 0) return false;

  return !cues.some((cue) => parsedLines.has(cue.text.trim()));
}

