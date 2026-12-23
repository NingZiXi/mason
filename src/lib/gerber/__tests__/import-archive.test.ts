import { expect, it } from 'vitest';
import JSZip from 'jszip';
import { openGerberArchive } from '../import-archive';

const validOutline = `%FSLAX24Y24*%\n%MOMM*%\nG01*\nX0Y0D02*\nX500000Y0D01*\nX500000Y400000D01*\nX0Y400000D01*\nX0Y0D01*\nM02*\n`;
const openOutline = `%FSLAX24Y24*%\n%MOMM*%\nG01*\nX0Y0D02*\nX500000Y0D01*\nX500000Y400000D01*\nM02*\n`;

async function archiveWith(files: Record<string, string>) {
  const zip = new JSZip();
  for (const [filename, content] of Object.entries(files)) zip.file(filename, content);
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  return openGerberArchive(bytes as unknown as File);
}

it('falls back to the next ranked outline when the preferred candidate is not closed', async () => {
  const archive = await archiveWith({
    'Gerber_BoardOutlineLayer.GKO': openOutline,
    'outline.GM1': validOutline,
  });

  const parsed = await archive.outline();
  expect(parsed?.filename).toBe('outline.GM1');
  expect(parsed?.scopes.panel.bbox.maxX).toBeCloseTo(50);
});

it('keeps the first invalid candidate when no candidate has a usable contour', async () => {
  const archive = await archiveWith({
    'Gerber_BoardOutlineLayer.GKO': openOutline,
    'outline.GM1': openOutline,
  });

  const parsed = await archive.outline();
  expect(parsed?.filename).toBe('Gerber_BoardOutlineLayer.GKO');
  expect(parsed?.scopes.panel.points).toEqual([]);
});

it('does not fall back from an invalid board outline to a low-confidence GME mechanical layer', async () => {
  const archive = await archiveWith({
    'Gerber_BoardOutlineLayer.GKO': openOutline,
    'Mechanical.GME': validOutline,
  });

  const parsed = await archive.outline();
  expect(parsed?.filename).toBe('Gerber_BoardOutlineLayer.GKO');
  expect(parsed?.scopes.panel.points).toEqual([]);
});
