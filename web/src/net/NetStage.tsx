// The "net" scene engine: a lesson scene that plays on a real simulated network.
//   scene.net:      the topology (see build.ts)
//   scene.switches: [{id, ..., if_off: [{dev, port?, ...fields}]}]  changes made when a switch is off
//   steps:          {show: [ids]} reveal devices, {ping|trace|tcp|dns: {...}}, {dhcp: "pc1"},
//                   {notes: {dev: text}}, {mark: {dev: good|bad|active}}
// Every result is computed by the simulator, so a switch really changes what happens.
import { useMemo } from "react";

import type { EngineProps } from "@/scenes/engines";

import { type NetSpec, buildNet } from "./build";
import { type Net, clone } from "./model";
import { NetCanvas } from "./NetCanvas";
import { type Hop, connect, dhcp, resolve, roundTrip, trace } from "./sim";

type Patch = { dev: string; port?: string } & Record<string, unknown>;
type Action = {
  show?: string[];
  ping?: { from: string; to: string };
  trace?: { from: string; to: string };
  tcp?: { from: string; to: string; port: number };
  dns?: { from: string; name: string };
  dhcp?: string;
  notes?: Record<string, string>;
  mark?: Record<string, "good" | "bad" | "active">;
};

function applyPatch(net: Net, p: Patch) {
  const d = net.devices.find((x) => x.id === p.dev);
  if (!d) return;
  const { dev: _d, port, ...fields } = p;
  const target = port ? (d.ports.find((x) => x.name === port) as unknown as Record<string, unknown> | undefined) : (d as unknown as Record<string, unknown>);
  if (!target) return;
  for (const [k, v] of Object.entries(fields)) {
    if (v === null) delete target[k];
    else target[k] = v;
  }
}

/** Run one step's action on the network; returns the animation and a one-line result. */
function act(net: Net, a: Action): { hops: Hop[]; result?: { ok: boolean; text: string } } {
  const name = (id: string) => net.devices.find((d) => d.id === id)?.name ?? id;
  if (a.ping) {
    let ip = a.ping.to;
    let hops: Hop[] = [];
    if (!/^\d/.test(ip)) {
      const r = resolve(net, a.ping.from, ip);
      hops = r.hops;
      if (!r.ok) return { hops, result: { ok: false, text: r.why } };
      ip = r.ip!;
    }
    const t = roundTrip(net, a.ping.from, ip);
    return { hops: [...hops, ...t.hops], result: t.ok ? { ok: true, text: `${name(a.ping.from)} → ${a.ping.to}: reply received` } : { ok: false, text: (t.fail ?? t.replyFail)!.why } };
  }
  if (a.trace) {
    const t = trace(net, a.trace.from, a.trace.to);
    return { hops: t.anim, result: { ok: t.done, text: t.done ? `Path: ${t.hops.map((h) => h.ip).join(" → ")}` : (t.fail?.why ?? "No reply") } };
  }
  if (a.tcp) {
    const c = connect(net, a.tcp.from, a.tcp.to, a.tcp.port);
    return { hops: c.hops, result: { ok: c.ok, text: c.ok ? `Port ${a.tcp.port} open on ${a.tcp.to}` : c.why } };
  }
  if (a.dns) {
    const r = resolve(net, a.dns.from, a.dns.name);
    return { hops: r.hops, result: { ok: r.ok, text: r.ok ? `${a.dns.name} = ${r.ip}` : r.why } };
  }
  if (a.dhcp) {
    const r = dhcp(net, a.dhcp);
    return { hops: r.hops, result: { ok: r.ok, text: r.why } };
  }
  return { hops: [] };
}

export function NetStage({ scene, index, steps, sw, reveal }: EngineProps) {
  const spec = scene.net as NetSpec;
  const offs = JSON.stringify(sw);
  const base = useMemo(() => {
    const n = buildNet(spec);
    for (const s of (scene.switches ?? []) as (Record<string, unknown> & { id: string; if_off?: Patch[]; if_on?: Patch[] })[]) {
      for (const p of (sw[s.id] ?? true) ? (s.if_on ?? []) : (s.if_off ?? [])) applyPatch(n, p);
    }
    return n;
  }, [spec, scene.switches, offs]); // eslint-disable-line react-hooks/exhaustive-deps

  // Replay every action up to this step, so earlier steps' effects (like a DHCP lease) stay.
  const view = useMemo(() => {
    const net = clone(base);
    const shown = new Set<string>();
    let notes: Record<string, string> = {};
    let marks: Record<string, "good" | "bad" | "active"> = {};
    let last: ReturnType<typeof act> = { hops: [] };
    const anyShow = steps.some((s) => (s as Action).show);
    steps.slice(0, index + 1).forEach((s, i) => {
      const a = s as unknown as Action;
      a.show?.forEach((id) => shown.add(id));
      if (a.notes) notes = { ...notes, ...a.notes };
      marks = a.mark ? { ...a.mark } : i === index ? {} : marks;
      const r = act(net, a);
      if (i === index) last = r;
    });
    return { net, visible: reveal && anyShow ? shown : null, notes, marks, last };
  }, [base, index, steps, reveal]);

  return (
    <div className="ns">
      <NetCanvas net={view.net} anim={view.last.hops.length ? { hops: view.last.hops, key: index * 1000 + (offs.length % 997) } : null} visible={view.visible} notes={view.notes} marks={view.marks} speed={360} />
      {/* The result line has its own strip under the drawing, so it never covers a device. */}
      <div className="ns-strip" role="status">
        {view.last.result ? (
          <p key={index} className={`ns-result ${view.last.result.ok ? "good" : "bad"}`}>
            {view.last.result.ok ? "✓ " : "✗ "}{view.last.result.text}
          </p>
        ) : <p className="ns-result idle" aria-hidden="true">·</p>}
      </div>
    </div>
  );
}
