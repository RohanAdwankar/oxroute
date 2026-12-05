/// Drops spoken filler sounds from dictated text.
export const withoutFillers = (text: string) => text.replace(/\s*\b(?:um+|uh+|erm+|hmm+)\b[,.…]*/gi, "").replace(/\s{2,}/g, " ").trim().replace(/^./, letter => letter.toUpperCase());
