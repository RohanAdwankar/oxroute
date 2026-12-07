import { clock } from "../lib/format";

type Observation = {count: number; firstAt: number; lastAt: number; firstText: string; lastText: string; firstDetail?: string; lastDetail?: string; recoveredAt?: number | null};

export function ConditionDetails({output}: {output: string}) {
  if (!output) return null;
  let incident: {type?: string; count?: number; observations?: Observation[]};
  try { incident = JSON.parse(output); } catch { return null; }
  if (!incident || incident.type !== "condition" || typeof incident.count !== "number" || incident.count < 2 || !Array.isArray(incident.observations)) return null;
  const observations = incident.observations.filter(item => item && typeof item.count === "number" && Number.isFinite(item.firstAt) && Number.isFinite(item.lastAt) && typeof item.firstText === "string" && typeof item.lastText === "string");
  return <details className="min-w-0 text-[11px] text-faint">
    <summary className="cursor-pointer">{incident.count} observations</summary>
    {observations.map((item, index) => <div key={index} className="mt-1 break-words whitespace-pre-wrap">
      <span>{item.count} times · {clock(item.firstAt)} to {clock(item.lastAt)}</span>
      <div>{item.firstText}</div>
      {item.firstDetail && <div>{item.firstDetail}</div>}
      {item.lastText !== item.firstText && <div>{item.lastText}</div>}
      {item.lastDetail && item.lastDetail !== item.firstDetail && <div>{item.lastDetail}</div>}
      {typeof item.recoveredAt === "number" && <div>Recovered {clock(item.recoveredAt)}</div>}
    </div>)}
  </details>;
}
