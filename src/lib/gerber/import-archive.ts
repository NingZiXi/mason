import { detectOutlineFiles } from './outline-detect';
import { extractOutlineScopes } from './parser';

type OutlineScopes = ReturnType<typeof extractOutlineScopes>;
export interface ParsedOutlineCandidate {
  filename: string;
  scopes: OutlineScopes;
}

/** Owned by one import, shared by its outline and optional paste readers. */
export async function openGerberArchive(file: File) {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(file);
  const filenames = Object.keys(zip.files).filter(name => !zip.files[name].dir);
  const candidates = detectOutlineFiles(filenames);
  const read = (name: string) => zip.files[name].async('string');
  let outline: Promise<ParsedOutlineCandidate | null> | undefined;
  const outlineCandidates = candidates.some(candidate => !candidate.filename.toLowerCase().endsWith('.gme'))
    ? candidates.filter(candidate => !candidate.filename.toLowerCase().endsWith('.gme'))
    : candidates;
  return { filenames, candidates, read, outline: () => candidates.length
    ? (outline ??= resolveOutlineCandidate(outlineCandidates, read)) : null };
}

/** Try the ranked candidates until one contains an actual closed board contour.
 * Keep the first parsed invalid candidate as a diagnostic/fallback for stencil mode.
 * GME is only considered when it is the archive's sole outline hint because it
 * commonly contains V-cut or mechanical geometry rather than a board perimeter.
 */
async function resolveOutlineCandidate(
  candidates: ReturnType<typeof detectOutlineFiles>,
  read: (name: string) => Promise<string>,
): Promise<ParsedOutlineCandidate | null> {
  let firstParsed: ParsedOutlineCandidate | undefined;
  let firstError: unknown;
  for (const candidate of candidates) {
    try {
      const parsed = { filename: candidate.filename, scopes: extractOutlineScopes(await read(candidate.filename)) };
      firstParsed ??= parsed;
      if (parsed.scopes.panel.points.length >= 3) return parsed;
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstParsed) return firstParsed;
  if (firstError !== undefined) throw firstError;
  return null;
}
export type GerberArchive = ReturnType<typeof openGerberArchive>;
