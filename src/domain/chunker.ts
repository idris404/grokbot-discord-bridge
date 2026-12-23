export const discordMessageLimit = 2_000;
export const maxReplyMessages = 5;
export const defaultReplyDelayMs = 600;
const fence = "```";

export function chunkMessage(content: string): string[] {
  const chunks: string[] = [];
  let chunk = "";
  let language: string | undefined;

  function flush() {
    if (chunk.length > 0) chunks.push(chunk + (language === undefined ? "" : `\n${fence}`));
    chunk = language === undefined ? "" : `${fence}${language}\n`;
  }

  for (const line of content.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const delimiter = /^ {0,3}```([\w+.#-]{0,32})[ \t]*\r?\n?$/.exec(line);
    if (delimiter && line.length <= 40 && (language === undefined || delimiter[1] === "")) {
      const nextLanguage = language === undefined ? delimiter[1] : undefined;
      const reserve = nextLanguage === undefined ? 0 : 4;
      if (chunk.length + line.length + reserve > discordMessageLimit) flush();
      chunk += line;
      language = nextLanguage;
      continue;
    }

    let remaining = line;
    while (remaining.length > 0) {
      const available = discordMessageLimit - chunk.length - (language === undefined ? 0 : 4);
      if (remaining.length <= available) {
        chunk += remaining;
        break;
      }
      let end = available;
      if (end > 0 && /[\uD800-\uDBFF]/.test(remaining[end - 1])) end--;
      chunk += remaining.slice(0, end);
      remaining = remaining.slice(end);
      flush();
    }
  }

  if (chunk.length > 0) flush();
  return chunks;
}
