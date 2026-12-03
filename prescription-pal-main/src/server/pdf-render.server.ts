/**
 * Rendu PDF → images, côté serveur uniquement.
 *
 * OpenRouter facture les PDF « fichier » avec un solde minimum de 0,50 $
 * (`This request requires at least $0.50 in balance for files`). Une
 * ordonnance PDF est pourtant une simple suite de pages : on la rasterise
 * localement en JPEG, puis le modèle vision la lit comme une photo. Avantages :
 * - même coût qu'un scan photo, pas de frais « fichier » ;
 * - plusieurs pages possibles dans un seul appel ;
 * - les croix rouges manuscrites restent visibles pour la sélection patient.
 *
 * Le rendu est volontairement borné (pages et taille) pour éviter qu'un PDF de
 * 15 Mo ne consomme trop de mémoire ou de tokens.
 */
export type RenderedPdfPage = {
  bytes: Uint8Array;
  mediaType: "image/jpeg";
  width: number;
  height: number;
};

const MAX_PAGES = 4;
const MAX_DIMENSION = 1800;
const MAX_SCALE = 2.5;
const JPEG_QUALITY = 82;

/**
 * Canvas factory minimale pour pdf.js dans Node. pdf.js attend une *classe*
 * constructeur (pas une instance) et utilise aussi `getNoAlphaContext` quand
 * il compose les couches d'images.
 */
function makeCanvasFactory(createCanvas: (w: number, h: number) => unknown) {
  return class NodeCanvasFactory {
    create(width: number, height: number) {
      if (width <= 0 || height <= 0) throw new Error("Taille de page PDF invalide");
      const canvas = createCanvas(width, height) as {
        getContext: (type: "2d", opts?: { alpha?: boolean; willReadFrequently?: boolean }) => unknown;
      };
      return {
        canvas,
        context: canvas.getContext("2d", { willReadFrequently: true }),
      };
    }

    getNoAlphaContext(canvas: {
      getContext: (type: "2d", opts?: { alpha?: boolean; willReadFrequently?: boolean }) => unknown;
    }) {
      return canvas.getContext("2d", { alpha: false, willReadFrequently: true });
    }

    reset(canvasAndContext: { canvas: { width: number; height: number } }, width: number, height: number) {
      if (!canvasAndContext.canvas) throw new Error("Canvas PDF manquant");
      canvasAndContext.canvas.width = width;
      canvasAndContext.canvas.height = height;
    }

    destroy(canvasAndContext: { canvas: { width: number; height: number } | null }) {
      if (canvasAndContext.canvas) {
        canvasAndContext.canvas.width = 0;
        canvasAndContext.canvas.height = 0;
        canvasAndContext.canvas = null;
      }
    }
  };
}

export async function renderPdfToImages(pdfBytes: Uint8Array): Promise<RenderedPdfPage[]> {
  if (pdfBytes.byteLength === 0) throw new Error("PDF vide");

  // Imports dynamiques : pdf.js et le canvas natif ne doivent jamais entrer
  // dans le bundle client. Le build Nitro les laisse dans node_modules.
  const [{ createCanvas, DOMMatrix, ImageData, Path2D }, pdfjs] = await Promise.all([
    import("@napi-rs/canvas"),
    import("pdfjs-dist/legacy/build/pdf.mjs"),
  ]);

  // pdf.js utilise ces globales du navigateur pour le rendu. @napi-rs/canvas
  // fournit des implémentations compatibles.
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.DOMMatrix ??= DOMMatrix;
  globals.ImageData ??= ImageData;
  globals.Path2D ??= Path2D;

  const CanvasFactory = makeCanvasFactory(createCanvas as (w: number, h: number) => unknown);

  // Copie : pdf.js peut transférer le buffer au worker et le détacher.
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    CanvasFactory,
    useSystemFonts: true,
  });

  let doc: Awaited<typeof loadingTask.promise> | null = null;
  try {
    doc = await loadingTask.promise;
    const pageCount = Math.min(doc.numPages, MAX_PAGES);
    if (pageCount === 0) throw new Error("PDF sans page");

    const pages: RenderedPdfPage[] = [];
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const base = page.getViewport({ scale: 1 });
      // Échelle positive même pour une page démesurée : sans borne basse, une
      // affiche A0 garderait sa taille native et pourrait épuiser la mémoire.
      const scale = Math.max(
        0.1,
        Math.min(MAX_SCALE, MAX_DIMENSION / Math.max(base.width, base.height)),
      );
      const viewport = page.getViewport({ scale });
      const width = Math.max(1, Math.ceil(viewport.width));
      const height = Math.max(1, Math.ceil(viewport.height));

      const canvas = createCanvas(width, height);
      const context = canvas.getContext("2d");
      // Fond blanc : un PDF transparent donnerait un JPEG noir.
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);

      // pdf.js type ses paramètres avec les types DOM du navigateur ; côté
      // Node, le canvas vient de @napi-rs/canvas et expose la même API 2D.
      await page.render({
        canvasContext: context as unknown as CanvasRenderingContext2D,
        canvas: canvas as unknown as HTMLCanvasElement,
        viewport,
        background: "#ffffff",
      }).promise;

      pages.push({
        bytes: canvas.toBuffer("image/jpeg", JPEG_QUALITY),
        mediaType: "image/jpeg",
        width,
        height,
      });
      page.cleanup();
    }
    return pages;
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}
