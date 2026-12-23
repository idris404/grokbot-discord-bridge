import { describe, expect, it } from "vitest";
import {
  maxInboundAttachmentBytes, maxInboundAttachments, maxOutboundFileBytes,
  prepareOutboundFile, sanitizeFilename, selectInboundAttachments,
  type InboundAttachment,
} from "../src/domain/index.js";

const channelId = "100000000000000001";
const attachmentId = "100000000000000002";
const cdnPath = `/attachments/${channelId}/${attachmentId}`;
const attachment: InboundAttachment = {
  id: attachmentId, filename: "../hello world.txt",
  url: `https://cdn.discordapp.com${cdnPath}/hello%20world.txt?ex=example&is=example&hm=example`,
  sizeBytes: maxInboundAttachmentBytes, contentType: "Text/Plain; charset=utf-8",
};

describe("Discord attachments", () => {
  it.each([
    ["../hello world.txt", "hello_world.txt"],
    ["C:\\folder\\.hidden", "hidden"],
    ["CON.txt", "_CON.txt"],
    ["..", "attachment"],
    ["..／escape.txt", "escape.txt"],
  ])("sanitizes %s to a safe basename", (input, expected) => {
    expect(sanitizeFilename(input)).toBe(expected);
    expect(sanitizeFilename("a".repeat(200))).toHaveLength(120);
  });

  it("preserves signed CDN URLs and extracts only validated metadata", () => {
    expect(selectInboundAttachments([attachment, attachment])).toEqual([{
      ...attachment, filename: "hello_world.txt", contentType: "text/plain",
    }]);
    const proxy = { ...attachment, url: attachment.url.replace("cdn.discordapp.com", "media.discordapp.net") };
    expect(selectInboundAttachments([proxy])[0].url).toBe(proxy.url);
  });

  it.each([
    `http://cdn.discordapp.com${cdnPath}/file`,
    `https://cdn.discordapp.com.invalid${cdnPath}/file`,
    `https://example.invalid${cdnPath}/file`,
    `https://user@cdn.discordapp.com${cdnPath}/file`,
    `https://cdn.discordapp.com:444${cdnPath}/file`,
    `https://cdn.discordapp.com${cdnPath}/file#fragment`,
    `https://cdn.discordapp.com${cdnPath}/foo%2Fbar`,
    `https://cdn.discordapp.com${cdnPath}/invalid%ff`,
    `https://cdn.discordapp.com/attachments/${channelId}/${channelId}/file`,
  ])("rejects unsafe or mismatched CDN metadata: %s", (url) => {
    expect(selectInboundAttachments([{ ...attachment, url }])).toEqual([]);
  });

  it("limits the number and size of accepted attachments", () => {
    const attachments = Array.from({ length: maxInboundAttachments + 2 }, (_, index) => {
      const id = String(100000000000000010n + BigInt(index));
      return { ...attachment, id, url: attachment.url.replace(attachmentId, id) };
    });
    const unsafe = { ...attachment, sizeBytes: maxInboundAttachmentBytes + 1 };
    const accepted = selectInboundAttachments([unsafe, ...attachments]);
    expect(accepted.map(({ id }) => id)).toEqual(attachments.slice(0, maxInboundAttachments).map(({ id }) => id));
    expect(selectInboundAttachments([{ ...attachment, sizeBytes: 1.5 }])).toEqual([]);
  });

  it("allows an outbound file at the limit and rejects empty and oversized files", () => {
    const bytes = new Uint8Array(maxOutboundFileBytes);
    const file = prepareOutboundFile({ filename: "../result.txt", bytes });
    expect(file.filename).toBe("result.txt");
    expect(file.bytes).toBe(bytes);
    expect(() => prepareOutboundFile({ filename: "file", bytes: new Uint8Array() })).toThrow(RangeError);
    expect(() => prepareOutboundFile({ filename: "file", bytes: new Uint8Array(maxOutboundFileBytes + 1) })).toThrow(RangeError);
  });
});

it.each([undefined, -1, NaN, Infinity])("omits unavailable or invalid voice duration %s", (durationSecs) => {
  const [note] = selectInboundAttachments([{ ...attachment, isVoiceMessage: true, durationSecs }]);
  expect(note.isVoiceMessage).toBe(true);
  expect(note).not.toHaveProperty("durationSecs");
});
