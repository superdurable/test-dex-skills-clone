import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
mkdirSync('definitions', {recursive:true});
for (const [flow, file] of [['HomeVisitFlow','home'], ['AdoptionApplicationFlow','adoption']]) {
  execFileSync('dexcli', ['visualize','src/flows.ts','--flow',flow,'--schema-version','2.0','--json','--out',`definitions/${file}`], {stdio:'inherit'});
  if (!JSON.parse(readFileSync(`definitions/${file}.json`, 'utf8')).valid) throw Error(`Invalid graph: ${flow}`);
}
