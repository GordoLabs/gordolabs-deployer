// Turns the documentation into one file to save. It happens in the page, because only a page can draw: the pictures become PNG,
// which more places that show Markdown can display than SVG.
import { strToU8, zipSync } from "fflate";
import { asImage } from "../shared/brand";
import type { Documentation, DraftmeshPicture } from "../shared/contract";

/** Sharp on a good screen. */
const SCALE = 2;
/** The longest side a browser draws. */
const LONGEST = 16_000;

type Picture = Documentation["pictures"][number];

async function toPng({ svg, width, height }: Picture): Promise<Uint8Array> {
  const image = new Image();
  image.src = asImage(svg);
  await image.decode();
  const scale = Math.min(SCALE, LONGEST / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (!blob) throw new Error("A picture could not be drawn");
  return new Uint8Array(await blob.arrayBuffer());
}

/** A folder with the pages and their pictures, as a zip file. */
export async function packDocumentation({ name, pages, pictures }: Documentation, draw = toPng): Promise<Uint8Array> {
  const files: Record<string, Uint8Array> = Object.fromEntries(pages.map(({ path, markdown }) => [`${name}/${path}`, strToU8(markdown)]));
  // One after the other: a canvas takes a lot of memory.
  for (const picture of pictures) files[`${name}/images/${picture.name}`] = await draw(picture);
  return zipSync(files);
}

/** The pictures as they travel to DraftMesh. */
export async function drawPictures({ pictures }: Documentation, draw = toPng): Promise<DraftmeshPicture[]> {
  const drawn: DraftmeshPicture[] = [];
  for (const picture of pictures) {
    const bytes = await draw(picture);
    let text = "";
    // In pieces: a call takes only so many arguments.
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    drawn.push({ name: picture.name, png: btoa(text) });
  }
  return drawn;
}

/** A browser puts it with the downloads, or asks where. So does the app. */
export async function saveDocumentation(documentation: Documentation): Promise<void> {
  const packed = await packDocumentation(documentation);
  const url = URL.createObjectURL(new Blob([packed as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${documentation.name}.zip`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
