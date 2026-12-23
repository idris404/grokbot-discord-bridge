import { maxInboundAttachmentBytes, selectInboundAttachments, type AttachmentContent, type InboundAttachment } from "../../domain/index.js";

const unsupported = { type: "text", text: "Unsupported attachment type." } as const;

function imageType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return "image/gif";
}

export async function readAttachment(
  channelId: string, attachments: InboundAttachment[], attachmentId: string,
): Promise<AttachmentContent> {
  const file = selectInboundAttachments(attachments).find(({ id }) => id === attachmentId);
  if (!file || !new URL(file.url).pathname.startsWith(`/attachments/${channelId}/`)) {
    throw new Error("Attachment unavailable");
  }
  const mime = file.contentType ?? "";
  const text = mime.startsWith("text/") || /^application\/(json|xml|yaml|x-yaml|javascript)$/.test(mime)
    || ((!mime || mime === "application/octet-stream") && /\.(txt|md|json|csv|tsv|log|yaml|yml|xml)$/i.test(file.filename));
  if (!text && !/^image\/(png|jpeg|gif|webp)$/.test(mime)) return unsupported;

  const response = await fetch(file.url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxInboundAttachmentBytes) {
    await response.body?.cancel();
    throw new Error("Attachment unavailable");
  }
  const bytes = Buffer.alloc(file.sizeBytes);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > bytes.length) throw new Error("Attachment exceeds declared size");
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== bytes.length) throw new Error("Incomplete attachment");
  if (!text) return imageType(bytes) === mime ? { type: "image", mimeType: mime, bytes } : unsupported;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return decoded.includes("\0") ? unsupported : { type: "text", text: decoded };
  } catch {
    return unsupported;
  }
}
