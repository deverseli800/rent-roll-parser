import {
  PDFArray,
  PDFDocument,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
} from 'pdf-lib';

export type TextLayer = 'present' | 'partial' | 'absent' | 'unknown';

/**
 * Does the PDF carry a real text layer, or is it page images only (a scan)?
 *
 * A page has a text layer when its content stream draws text (a Tj/TJ operator).
 * A scanned page is one big image XObject with no text operators. OCR'd scans
 * carry (usually invisible) text, which counts as present: the layer exists,
 * though its quality is the OCR engine's, not the document's.
 *
 * This is a structural check, not a statement about what the model relied on.
 * The model is given both the text and the page images; it is the ABSENCE of a
 * text layer that guarantees it was reading pixels.
 *
 * `unknown` when the file cannot be parsed or its streams cannot be decoded —
 * callers must treat that as "could be a scan".
 */
export async function detectTextLayer(buffer: Buffer): Promise<TextLayer> {
  try {
    const doc = await PDFDocument.load(buffer, { ignoreEncryption: true, updateMetadata: false });
    const pages = doc.getPages();
    if (pages.length === 0) return 'unknown';

    let withText = 0;
    for (const page of pages) {
      if (pageDrawsText(doc, page.node.Contents())) withText++;
    }
    if (withText === 0) return 'absent';
    return withText === pages.length ? 'present' : 'partial';
  } catch {
    return 'unknown';
  }
}

const TEXT_SHOWING_OPERATOR = /(?:\)|\]|>)\s*(?:Tj|TJ)\b|\bBT\b[\s\S]*?\bET\b/;

function pageDrawsText(doc: PDFDocument, contents: unknown): boolean {
  const streams: PDFStream[] = [];
  const collect = (obj: unknown) => {
    const resolved = obj instanceof PDFRef ? doc.context.lookup(obj) : obj;
    if (resolved instanceof PDFArray) {
      for (let i = 0; i < resolved.size(); i++) collect(resolved.get(i));
    } else if (resolved instanceof PDFStream) {
      streams.push(resolved);
    }
  };
  collect(contents);

  for (const s of streams) {
    try {
      const bytes = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents();
      if (TEXT_SHOWING_OPERATOR.test(Buffer.from(bytes).toString('latin1'))) return true;
    } catch {
      // Undecodable stream (exotic filter): cannot tell for this page.
      throw new Error('undecodable content stream');
    }
  }
  return false;
}
