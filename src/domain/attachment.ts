export const maxInboundAttachments = 10;
export const maxInboundAttachmentBytes = 8 * 1024 * 1024;
export const maxOutboundFileBytes = 8 * 1024 * 1024;

export interface InboundAttachment {
  id: string;
  filename: string;
  url: string;
  sizeBytes: number;
  contentType?: string;
  isVoiceMessage?: true;
  durationSecs?: number;
}

export type AttachmentContent =
  | { type: "image"; mimeType: string; bytes: Uint8Array }
  | { type: "text"; text: string };

export interface OutboundFile {
  filename: string;
  bytes: Uint8Array;
}

const cdnHosts = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

export function sanitizeFilename(filename: string): string {
  const basename = filename.normalize("NFKC").split(/[\\/]/).at(-1) ?? "";
  const safe = basename.trim().replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 120).replace(/\.+$/, "");
  if (!safe) return "attachment";
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(safe) ? `_${safe.slice(0, 119)}` : safe;
}

function safeCdnUrl(raw: string, attachmentId: string): string | undefined {
  if (raw.length > 4_096 || !raw.startsWith("https://") || raw.includes("\\")) return undefined;
  try {
    const url = new URL(raw);
    if (!cdnHosts.has(url.hostname) || url.port || url.username || url.password || url.hash) return undefined;
    const path = /^\/attachments\/\d{17,20}\/(\d{17,20})\/([^/]+)$/.exec(url.pathname);
    if (path?.[1] !== attachmentId) return undefined;
    const segment = decodeURIComponent(path[2]);
    if (segment.includes("/") || segment.includes("\\") || segment === "." || segment === "..") return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export function selectInboundAttachments(
  attachments: Iterable<InboundAttachment>,
): InboundAttachment[] {
  const safe: InboundAttachment[] = [];
  const seen = new Set<string>();
  for (const { id, filename, url, sizeBytes, contentType, isVoiceMessage, durationSecs } of attachments) {
    if (seen.has(id) || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > maxInboundAttachmentBytes) continue;
    const safeUrl = safeCdnUrl(url, id);
    if (!safeUrl) continue;
    const mime = contentType?.split(";", 1)[0].trim().toLowerCase();
    safe.push({
      id, filename: sanitizeFilename(filename), url: safeUrl, sizeBytes,
      ...(isVoiceMessage === true ? { isVoiceMessage } : {}),
      ...(isVoiceMessage === true && durationSecs !== undefined && Number.isFinite(durationSecs) && durationSecs >= 0
        ? { durationSecs } : {}),
      ...(/^[a-z0-9][a-z0-9.+-]{0,62}\/[a-z0-9][a-z0-9.+-]{0,62}$/.test(mime ?? "") ? { contentType: mime } : {}),
    });
    seen.add(id);
    if (safe.length === maxInboundAttachments) break;
  }
  return safe;
}

export function prepareOutboundFile({ filename, bytes }: OutboundFile): OutboundFile {
  if (bytes.byteLength === 0 || bytes.byteLength > maxOutboundFileBytes) {
    throw new RangeError("Upload size must be from 1 byte to 8 MiB");
  }
  return { filename: sanitizeFilename(filename), bytes };
}
