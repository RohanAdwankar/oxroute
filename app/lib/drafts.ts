/**
 * Half-written words, kept while you look at something else.
 *
 * A composer unmounts whenever the main column changes -- a board, the
 * fleet, another session -- and what you had typed went with it. It lives
 * out here instead, under the name of whatever you were typing to.
 */
import {isInboxSource} from "./inbox-context";

const drafts = new Map<string, string>();
export type QuoteReference = {agentId:string;contextAgentId?:string;title:string;reviewId?:string;taskId?:string;evidenceEntryIds?:number[]};
export type InboxSource = {id:string;revision:number;contextRevision:number;source:string;label:string;url?:string;members:{id:string;revision:number}[]};
export type DiffQuote = { inbox?:InboxSource; reference?:QuoteReference; decision?:{id:string;revision:string}; text: string; path: string; rows: { text: string; old: number | null; next: number | null }[] };
const diffDrafts = new Map<string, DiffQuote[]>();
const fileDrafts = new Map<string, File[]>();
export const DRAFT_CHANGED = "oxroute.draftChanged";
export type ComposerDraft = { text: string; diffs: DiffQuote[]; files: File[] };
export const filesFor = (who: string): File[] => fileDrafts.get(who) ?? [];
export const keepFiles = (who: string, files: File[]): void => { if (files.length) fileDrafts.set(who, files); else fileDrafts.delete(who); };
export const composerDraft = (who: string): ComposerDraft => ({ text: draftFor(who), diffs: diffsFor(who), files: filesFor(who) });

export function receiveDraft(who: string, draft: ComposerDraft): void {
  const current = composerDraft(who);
  keepDraft(who, current.text && draft.text && current.text !== draft.text ? `${current.text}\n\n${draft.text}` : current.text || draft.text);
  keepDiffs(who, [...new Map([...current.diffs, ...draft.diffs].map(diff => [JSON.stringify(diff), diff])).values()]);
  keepFiles(who, [...current.files, ...draft.files]);
  window.dispatchEvent(new CustomEvent(DRAFT_CHANGED, { detail: who }));
}

export function clearDraft(who: string): void {
  keepDraft(who, ""); keepDiffs(who, []); keepFiles(who, []);
  window.dispatchEvent(new CustomEvent(DRAFT_CHANGED, { detail: who }));
}

function validQuote(value:unknown):value is DiffQuote {
  if(!value||typeof value!=="object")return false;const quote=value as DiffQuote,reference=quote.reference;
  return typeof quote.text==="string"&&typeof quote.path==="string"&&Array.isArray(quote.rows)&&quote.rows.every(row=>row&&typeof row.text==="string"&&[row.old,row.next].every(line=>line===null||Number.isSafeInteger(line)))&&(quote.inbox==null||isInboxSource(quote.inbox))&&(reference==null||([reference.agentId,reference.title].every(value=>typeof value==="string")&&[reference.contextAgentId,reference.reviewId,reference.taskId].every(value=>value==null||typeof value==="string")&&(reference.evidenceEntryIds==null||(Array.isArray(reference.evidenceEntryIds)&&reference.evidenceEntryIds.every(Number.isSafeInteger)))))&&(quote.decision==null||(typeof quote.decision.id==="string"&&typeof quote.decision.revision==="string"));
}
export function diffsFor(who: string): DiffQuote[] {
  if(!diffDrafts.has(who))try{const saved=JSON.parse(sessionStorage.getItem(`oxroute.quotes.${who}`)??"[]");if(Array.isArray(saved))diffDrafts.set(who,saved.filter(validQuote));}catch{ /* Active quotes remain usable when storage is unavailable. */ }
  return diffDrafts.get(who)??[];
}
export function keepDiffs(who: string, diffs: DiffQuote[]): void {
  if (diffs.length) diffDrafts.set(who, diffs);
  else diffDrafts.delete(who);
  try{if(diffs.length)sessionStorage.setItem(`oxroute.quotes.${who}`,JSON.stringify(diffs));else sessionStorage.removeItem(`oxroute.quotes.${who}`);}catch{ /* Preserve the active draft when browser storage is unavailable. */ }
}

export function draftFor(who: string): string {
  if (!drafts.has(who)) {
    try { const saved=sessionStorage.getItem(`oxroute.draft.${who}`); if(saved)drafts.set(who,saved); } catch { /* Keep editing when browser storage is unavailable. */ }
  }
  return drafts.get(who) ?? "";
}

export function keepDraft(who: string, text: string): void {
  if (text) drafts.set(who, text);
  else drafts.delete(who);
  try { if(text)sessionStorage.setItem(`oxroute.draft.${who}`,text);else sessionStorage.removeItem(`oxroute.draft.${who}`); } catch { /* The active draft remains in memory. */ }
}
