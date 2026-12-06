import {readFile} from 'node:fs/promises';
import ts from 'typescript';
// Lets node import the app's .ts modules unchanged.
export async function load(url,context,next){
 if(!url.endsWith('.ts'))return next(url,context);
 const source=ts.transpileModule(await readFile(new URL(url),'utf8'),{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
 return {format:'module',source,shortCircuit:true};
}
