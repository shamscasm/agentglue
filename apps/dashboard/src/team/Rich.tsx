import type { ReactNode } from "react";

// The small part of Markdown that agents actually use in chat. Everything is
// built as React nodes, so nothing an agent writes is ever treated as HTML.

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?'"])|((?<![\w@/.])@[a-z0-9][a-z0-9_-]*)/gi;

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    if (match.index > at) out.push(text.slice(at, match.index));
    const [all, code, bold, label, href, bare, mention] = match;
    const key = match.index;
    if (code) out.push(<code key={key}>{code.slice(1, -1)}</code>);
    else if (bold) out.push(<strong key={key}>{bold.slice(2, -2)}</strong>);
    else if (href || bare) out.push(<a key={key} href={href ?? bare} target="_blank" rel="noreferrer noopener">{label ?? bare}</a>);
    else if (mention) out.push(<span key={key} className="tm-mention">{mention}</span>);
    at = match.index + all.length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

export function Rich({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  text.split(/(```[\s\S]*?(?:```|$))/).forEach((part, p) => {
    if (part.startsWith("```")) {
      blocks.push(<pre key={`c${p}`} tabIndex={0}>{part.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "")}</pre>);
      return;
    }
    part.split(/\n{2,}/).forEach((block, b) => {
      const lines = block.split("\n").filter((l) => l.trim());
      let list: ReactNode[] = [];
      let prose: ReactNode[] = [];
      const key = `${p}.${b}`;
      const flush = () => {
        if (prose.length) blocks.push(<p key={`${key}p${blocks.length}`}>{prose}</p>);
        if (list.length) blocks.push(<ul key={`${key}l${blocks.length}`}>{list}</ul>);
        prose = [];
        list = [];
      };
      lines.forEach((line, i) => {
        const item = /^\s*(?:[-*]|(\d+\.))\s+(.*)$/.exec(line);
        const heading = /^#{1,6}\s+(.*)$/.exec(line);
        if (item) {
          if (prose.length) flush();
          list.push(<li key={i}>{item[1] ? `${item[1]} ` : ""}{inline(item[2]!)}</li>);
        } else {
          if (list.length) flush();
          if (prose.length) prose.push(<br key={`br${i}`} />);
          prose.push(<span key={i}>{heading ? <strong>{inline(heading[1]!)}</strong> : inline(line)}</span>);
        }
      });
      flush();
    });
  });
  return <div className="tm-rich">{blocks}</div>;
}
