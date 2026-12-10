"use client";

import { useCallback, useEffect, useState } from "react";

import { api, follow } from "../lib/api";
import { clock } from "../lib/format";
import type { Agent, GmailAccess as Access } from "../lib/types";

/** Agents never see Gmail until the user opens a two hour window here. */
export function GmailAccess({ agents }: { agents: Agent[] }) {
  const [state, setState] = useState<Access | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { api.gmailAccess().then(setState).catch(() => {}); }, []);
  useEffect(() => {
    load();
    return follow(event => { if (event.type === "sync") load(); });
  }, [load]);
  const name = (id: string) => agents.find(agent => agent.id === id)?.name || "An agent";
  const act = async (run: () => Promise<unknown>) => { setBusy(true); try { await run(); } finally { setBusy(false); load(); } };
  const access = state?.access;
  const grants = Object.entries(access?.grants ?? {});
  if (!access || (!access.requests.length && !grants.length && !access.standing.length)) return null;
  const button = "cursor-pointer px-2 py-1 text-[11.5px] disabled:opacity-40";
  return <div className="px-[18px] py-3 text-[11.5px]" role="region" aria-label="Gmail access">
    {access.requests.map(request => <div key={request.id} className="mb-2">
      <p className="text-ink">{name(request.agentId)} asks to read Gmail</p>
      {request.reason && <p className="mt-1 text-mid">{request.reason}</p>}
      <div className="mt-2 flex gap-2">
        <button type="button" disabled={busy} onClick={() => act(() => api.decideGmail(request.id, true))} className={`${button} bg-ink text-paper`}>Allow 2 hours</button>
        {request.agentId === state?.focusAgentId && <button type="button" disabled={busy} onClick={() => act(() => api.decideGmail(request.id, true, true))} className={`${button} text-mid hover:text-ink`}>Always allow</button>}
        <button type="button" disabled={busy} onClick={() => act(() => api.decideGmail(request.id, false))} className={`${button} text-mid hover:text-ink`}>Decline</button>
      </div>
    </div>)}
    {access.standing.map(agentId => <div key={agentId} className="flex items-center justify-between text-mid">
      <span>{name(agentId)} can always read Gmail</span>
      <button type="button" disabled={busy} onClick={() => act(() => api.revokeGmail(agentId))} className={`${button} hover:text-ink`}>Revoke</button>
    </div>)}
    {grants.map(([agentId, until]) => <div key={agentId} className="flex items-center justify-between text-mid">
      <span>{name(agentId)} can read Gmail until {clock(until)}</span>
      <button type="button" disabled={busy} onClick={() => act(() => api.revokeGmail(agentId))} className={`${button} hover:text-ink`}>Revoke</button>
    </div>)}
  </div>;
}
