// The network workspace: canvas + goals + the selected device's settings and terminal.
//   mode "lab"  - a lesson's lab: a prepared network and goals to reach
//   mode "play" - the free playground: add, connect, drag and configure anything
import { useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/lib/api";
import { useSession } from "@/lib/session";

import { type NetSpec, buildNet, freePort } from "./build";
import { DevicePanel } from "./DevicePanel";
import { type Goal, checkGoal } from "./goals";
import { type Device, type Kind, type Net, clone, peer, splitEnd } from "./model";
import { type Anim, KindIcon, NetCanvas } from "./NetCanvas";
import type { Hop } from "./sim";
import { TEMPLATES } from "./templates";
import { type TermState, Terminal, initTerm } from "./Terminal";

export type NetLabSpec = {
  intro?: string;
  net: NetSpec;
  goals: Goal[];
  start?: string; // device selected at the start
  tryCommands?: Record<string, string[]>; // suggested commands per device
  solution?: { dev: string; cmd: string }[]; // used by the content checks
};

type Props =
  | { mode: "lab"; spec: NetLabSpec; topic?: string; phone?: boolean }
  | { mode: "play"; initial?: Net; onSave?: (net: Net) => void; phone?: boolean };

const ADD: { kind: Kind; label: string }[] = [
  { kind: "pc", label: "PC" },
  { kind: "laptop", label: "Laptop" },
  { kind: "server", label: "Server" },
  { kind: "switch", label: "Switch" },
  { kind: "router", label: "Router" },
  { kind: "firewall", label: "Firewall" },
  { kind: "internet", label: "Internet" },
];

export function NetLab(props: Props) {
  const lab = props.mode === "lab" ? props.spec : null;
  const fresh = (): Net => (lab ? buildNet(lab.net) : props.mode === "play" && props.initial ? clone(props.initial) : buildNet(TEMPLATES[0]!.spec));
  const [net, setNet] = useState<Net>(fresh);
  const [version, setVersion] = useState(0);
  const [sel, setSel] = useState<string | null>(lab?.start ?? net.devices[0]?.id ?? null);
  const [tab, setTab] = useState<"settings" | "terminal">(lab ? "terminal" : "settings");
  const [terms, setTerms] = useState<Record<string, TermState>>({});
  const [anim, setAnim] = useState<Anim>(null);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [msg, setMsg] = useState("");
  const [openWhy, setOpenWhy] = useState<number | null>(null);
  const { user, celebrate } = useSession();
  const reported = useRef(false);

  const bump = () => setVersion((v) => v + 1);
  const play = (hops: Hop[]) => { if (hops.length) setAnim({ hops, key: Date.now() }); };
  const device = net.devices.find((d) => d.id === sel) ?? null;

  // Goals re-check whenever the network changes.
  const goals = useMemo(() => (lab ? lab.goals.map((g) => ({ g, s: checkGoal(net, g) })) : []), [lab, net, version]);
  const done = goals.length > 0 && goals.every((x) => x.s.met);
  useEffect(() => {
    if (!done || reported.current || props.mode !== "lab" || !props.topic) return;
    reported.current = true;
    if (user) void api("/events", { body: { kind: "net_lab_passed", topic: props.topic } }).then((r) => celebrate(r as never)).catch(() => undefined);
  }, [done]); // eslint-disable-line react-hooks/exhaustive-deps

  // Playground: keep the latest network saved.
  useEffect(() => { if (props.mode === "play") props.onSave?.(net); }, [version]); // eslint-disable-line react-hooks/exhaustive-deps

  const reset = () => {
    setNet(fresh());
    setTerms({});
    setAnim(null);
    setMsg("");
    reported.current = false;
    bump();
  };

  const term = device ? terms[device.id] ?? initTerm(device) : null;

  // ---------------------------------------------------------------- playground actions
  const addDevice = (kind: Kind) => {
    const n = net.devices.filter((d) => d.kind === kind).length + 1;
    let id = `${kind}${n}`;
    while (net.devices.some((d) => d.id === id)) id += "x";
    const spot = [[50, 50], [30, 30], [70, 30], [30, 70], [70, 70], [15, 50], [85, 50], [50, 18], [50, 82]].find(([x, y]) => !net.devices.some((d) => Math.abs(d.x - x!) < 9 && Math.abs(d.y - y!) < 12)) ?? [50, 50];
    const made = buildNet({ devices: [{ id, kind, x: spot[0]!, y: spot[1]!, ...(kind === "internet" ? { hosts: { "93.184.216.34": { name: "example.com", ports: [80, 443] }, "8.8.8.8": { name: "dns.google", ports: [53] } }, ports: [{ name: "isp", ip: "203.0.113.1/30" }] } : {}) }] }).devices[0]!;
    // Unique MACs in this network.
    const used = net.devices.length + 1;
    made.ports.forEach((p, i) => { p.mac = `00:1a:2b:${((used >> 8) & 255).toString(16).padStart(2, "0")}:${(used & 255).toString(16).padStart(2, "0")}:${(i + 1).toString(16).padStart(2, "0")}`; });
    if (kind === "pc" || kind === "laptop") made.name = `${kind === "pc" ? "PC" : "Laptop"}${n}`;
    net.devices.push(made);
    setSel(id);
    setTab("settings");
    bump();
  };

  const pick = (id: string) => {
    if (!connecting) {
      setSel(id);
      return;
    }
    if (!connectFrom) {
      setConnectFrom(id);
      setMsg(`Now pick the device to connect ${net.devices.find((d) => d.id === id)?.name} to.`);
      return;
    }
    if (connectFrom === id) return;
    const a = net.devices.find((d) => d.id === connectFrom)!, b = net.devices.find((d) => d.id === id)!;
    const pa = freePort(net, a), pb = freePort(net, b);
    if (!pa || !pb) {
      setMsg(`${(!pa ? a : b).name} has no free port. Unplug a cable first.`);
    } else {
      net.links.push({ a: `${a.id}:${pa}`, b: `${b.id}:${pb}` });
      setMsg(`Connected ${a.name} (${pa}) to ${b.name} (${pb}).`);
      bump();
    }
    setConnectFrom(null);
    setConnecting(false);
  };

  const removeDevice = (d: Device) => {
    net.devices = net.devices.filter((x) => x.id !== d.id);
    net.links = net.links.filter((l) => splitEnd(l.a)[0] !== d.id && splitEnd(l.b)[0] !== d.id);
    setSel(net.devices[0]?.id ?? null);
    bump();
  };

  const unplug = (d: Device, port: string) => {
    net.links = net.links.filter((l) => l.a !== `${d.id}:${port}` && l.b !== `${d.id}:${port}`);
    bump();
  };

  // ---------------------------------------------------------------- layout
  const goalsCard = lab && (
    <section className={`nl-goals ${done ? "done" : ""}`} aria-label="Lab goals">
      <header><b>{done ? "Lab complete ✓" : "Your goals"}</b><span>{goals.filter((x) => x.s.met).length} / {goals.length}</span></header>
      <ol>
        {goals.map(({ g, s }, i) => (
          <li key={i} className={s.met ? "met" : ""}>
            <button type="button" onClick={() => setOpenWhy(openWhy === i ? null : i)} aria-expanded={openWhy === i}>
              <i aria-hidden="true">{s.met ? "✓" : i + 1}</i><span>{g.text}</span>
            </button>
            {openWhy === i && !s.met && <p className="nl-why">{s.why}</p>}
          </li>
        ))}
      </ol>
    </section>
  );

  const cables = device && props.mode === "play" ? device.ports.map((p) => ({ p, other: peer(net, device.id, p.name) })).filter((x) => x.other) : [];

  return (
    <div className={`nl nl-${props.mode}`}>
      <div className="nl-left">
        {props.mode === "play" ? (
          <div className="nl-tools" role="toolbar" aria-label="Build your network">
            {ADD.map((a) => (
              <button key={a.kind} type="button" className="nl-add" onClick={() => addDevice(a.kind)} title={`Add a ${a.label.toLowerCase()}`}>
                <span className="nl-mini"><KindIcon kind={a.kind} /></span>{a.label}
              </button>
            ))}
            <span className="nl-sep" />
            <button type="button" className={`nl-tool ${connecting ? "on" : ""}`} aria-pressed={connecting} onClick={() => { setConnecting(!connecting); setConnectFrom(null); setMsg(connecting ? "" : "Pick the first device to connect."); }}>⟷ Connect</button>
          </div>
        ) : (
          lab?.intro && <p className="nl-intro">{lab.intro}</p>
        )}
        <div className="nl-canvas">
          <NetCanvas net={net} anim={anim} selected={sel} onSelect={pick} highlight={connectFrom} showPorts
            onMove={props.mode === "play" ? (id, x, y) => { const d = net.devices.find((q) => q.id === id); if (d) { d.x = x; d.y = y; bump(); } } : undefined} />
          <button type="button" className="nl-reset" onClick={reset}>{props.mode === "lab" ? "↺ Reset lab" : "↺ Start over"}</button>
        </div>
        {msg && <p className="nl-msg" role="status">{msg}</p>}
      </div>
      <div className="nl-right">
        {goalsCard}
        {device ? (
          <section className="nl-dev" aria-label={`${device.name}`}>
            <div className="nl-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={tab === "terminal"} onClick={() => setTab("terminal")}>{device.kind === "pc" || device.kind === "laptop" || device.kind === "server" ? "Terminal" : "Console"}</button>
              <button type="button" role="tab" aria-selected={tab === "settings"} onClick={() => setTab("settings")}>Settings</button>
              <span className="nl-devname"><span className="nl-mini"><KindIcon kind={device.kind} /></span>{device.name}</span>
            </div>
            {tab === "terminal" && term && device.kind !== "internet" ? (
              <Terminal key={device.id} net={net} device={device} state={term}
                onState={(s) => setTerms((t) => ({ ...t, [device.id]: s }))}
                onRun={(hops, changed) => { play(hops); if (changed) bump(); else setVersion((v) => v + 1); }}
                suggestions={lab?.tryCommands?.[device.id]} />
            ) : tab === "terminal" ? (
              <p className="nl-empty">The internet has no console here. Pick one of your devices.</p>
            ) : (
              <div className="nl-settings">
                <DevicePanel key={`${device.id}-${version}`} net={net} device={device} onChange={bump} onAnim={play} onTerminal={() => setTab("terminal")} />
                {props.mode === "play" && (
                  <div className="dp-sec">
                    <header><h4>Cables</h4></header>
                    {cables.length ? (
                      <ul className="dp-list">{cables.map(({ p, other }) => (
                        <li key={p.name}><code>{p.name}</code> → {net.devices.find((x) => x.id === other![0])?.name} <code>{other![1]}</code>
                          <button type="button" className="dp-x" aria-label={`Unplug ${p.name}`} onClick={() => unplug(device, p.name)}>×</button></li>
                      ))}</ul>
                    ) : <p className="dp-note">No cables. Use ⟷ Connect.</p>}
                    <button type="button" className="dp-btn danger" onClick={() => removeDevice(device)}>Remove {device.name}</button>
                  </div>
                )}
              </div>
            )}
          </section>
        ) : (
          <p className="nl-empty">{props.mode === "play" ? "Add a device to start, or pick one on the canvas." : "Pick a device on the canvas."}</p>
        )}
      </div>
    </div>
  );
}
