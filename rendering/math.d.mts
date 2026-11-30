export type MathPart={text:string;math?:string;display?:boolean};
export function mathParts(source:string):MathPart[];
export function normalizeMath(source:string):string;
export const texOptions:{packages:string[]};
