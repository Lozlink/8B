import QRCode from "qrcode";

/** A QR code as rows of dark (true) and light (false) modules, quiet zone not included. */
export type QrMatrix = boolean[][];

/** Error correction M: survives a scuffed print without making the code dense. */
export function qrMatrix(text: string): QrMatrix {
  const modules = QRCode.create(text, { errorCorrectionLevel: "M" }).modules;
  const { size } = modules;
  return Array.from({ length: size }, (_, r) => Array.from({ length: size }, (_, c) => modules.get(r, c) === 1));
}
