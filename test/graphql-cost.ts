// GitHub's documented price of a GraphQL query (#391): each connection with a first or last argument needs one request for each node
// of its parent connections, and the price is the sum of these requests divided by 100 and rounded, at least 1. nodes(ids:) multiplies
// its children by the count of its IDs. Fragments are inlined. A dry run of the real documents gave the same price or 1 point less.
export function queryCost(query: string, variables: Readonly<Record<string, unknown>> = {}): number {
  const fragments = new Map<string, string>();
  const definition = /fragment (\w+) on \w+ \{/g;
  for (let match = definition.exec(query); match; match = definition.exec(query)) fragments.set(match[1], block(query, definition.lastIndex - 1));
  const main = query.slice(0, query.search(/fragment \w+ on/) === -1 ? query.length : query.search(/fragment \w+ on/));
  const inline = (text: string): string => text.replace(/\.\.\.(?!\s*on\b)\s*(\w+)/g, (_, name: string) => inline(fragments.get(name) ?? ""));
  const text = inline(main);
  let requests = 0;
  const stack: number[] = [1];
  const token = /(\w+)\s*(\([^)]*\))?\s*(?:@\w+\([^)]*\)\s*)?\{|\}/g;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    if (match[0] === "}") {
      stack.pop();
      continue;
    }
    const [, name, args = ""] = match;
    const scale = stack.at(-1)!;
    const page = /\b(?:first|last):\s*(\$?\w+)/.exec(args)?.[1];
    if (page !== undefined) {
      const size = page.startsWith("$") ? Number(variables[page.slice(1)]) : Number(page);
      requests += scale;
      stack.push(scale * size);
    } else if (name === "nodes" && /\bids:\s*\$(\w+)/.test(args)) {
      const ids = variables[/\bids:\s*\$(\w+)/.exec(args)![1]];
      stack.push(scale * (Array.isArray(ids) ? ids.length : 1));
    } else stack.push(scale);
  }
  return Math.max(1, Math.round(requests / 100));
}

// The text inside the braces that open at start.
function block(text: string, start: number): string {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}" && (depth -= 1) === 0) return text.slice(start + 1, index);
  }
  return text.slice(start + 1);
}
