// Settings for the selected device, like the adapter settings on a PC or a router's web page.
// Every change applies at once and the network re-checks itself.
import { type ReactNode, useEffect, useState } from "react";

import { splitAddr } from "./build";
import { type Device, type Net, type Rule, inCidr, isHost, isIp, networkOf, peer, prefixToMask } from "./model";
import { KindIcon } from "./NetCanvas";
import { type Hop, dhcp } from "./sim";

type Props = { net: Net; device: Device; onChange: () => void; onAnim: (hops: Hop[]) => void; onTerminal?: () => void; locked?: boolean };

/** A text field that commits on Enter/blur and only when the value is valid. */
function Field({ label, value, valid, onCommit, placeholder, mono = true, width }: { label: string; value: string; valid: (v: string) => boolean; onCommit: (v: string) => void; placeholder?: string; mono?: boolean; width?: string }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const ok = v === "" || valid(v);
  const commit = () => { if (ok && v !== value) onCommit(v.trim()); };
  return (
    <label className="dp-field" style={width ? { width } : undefined}>
      <span>{label}</span>
      <input className={`${mono ? "mono" : ""} ${ok ? "" : "bad"}`} value={v} placeholder={placeholder} spellCheck={false}
        onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
    </label>
  );
}

const cidrOk = (v: string) => { const a = splitAddr(v); return !!a && isIp(a[0]); };
const ipOk = (v: string) => isIp(v);

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return <section className="dp-sec"><header><h4>{title}</h4>{aside}</header>{children}</section>;
}

export function DevicePanel({ net, device: d, onChange, onAnim, onTerminal, locked }: Props) {
  const change = (fn: () => void) => { fn(); onChange(); };
  const kindLabel = { pc: "PC", laptop: "Laptop", server: "Server", switch: "Switch", router: "Router", firewall: "Firewall", internet: "Internet (your provider)" }[d.kind];
  return (
    <div className="dp">
      <div className="dp-head">
        <span className="dp-icon"><KindIcon kind={d.kind} /></span>
        <div>
          {locked ? <b>{d.name}</b> : <Field label="" value={d.name} valid={(v) => v.length > 0 && v.length <= 24} onCommit={(v) => change(() => { d.name = v; })} mono={false} />}
          <small>{kindLabel}{d.os ? ` · ${d.os === "windows" ? "Windows" : "Linux"}` : ""}</small>
        </div>
        {onTerminal && d.kind !== "internet" && <button type="button" className="dp-term" onClick={onTerminal}>{d.kind === "pc" || d.kind === "laptop" || d.kind === "server" ? "Open terminal" : "Open console"}</button>}
      </div>
      {isHost(d) && <HostSettings net={net} d={d} change={change} onAnim={onAnim} onChange={onChange} />}
      {(d.kind === "router" || d.kind === "firewall") && <RouterSettings net={net} d={d} change={change} />}
      {d.kind === "switch" && <SwitchSettings net={net} d={d} change={change} />}
      {d.kind === "internet" && (
        <Section title="Websites on the internet">
          <ul className="dp-list">{Object.entries(d.hosts ?? {}).map(([ip, h]) => <li key={ip}><b>{h.name}</b> <code>{ip}</code> <small>ports {h.ports.join(", ")}</small></li>)}</ul>
          <p className="dp-note">Your network reaches these through your provider ({d.ports.find((p) => p.ip)?.ip ?? "no address"}).</p>
        </Section>
      )}
    </div>
  );
}

function HostSettings({ net, d, change, onAnim, onChange }: { net: Net; d: Device; change: (fn: () => void) => void; onAnim: (h: Hop[]) => void; onChange: () => void }) {
  const p = d.ports[0]!;
  const auto = !!p.dhcp;
  const [msg, setMsg] = useState("");
  const renew = () => { const r = dhcp(net, d.id); setMsg(r.ok ? `Got ${r.ip}` : r.why); onAnim(r.hops); onChange(); };
  const linked = peer(net, d.id, p.name);
  return (
    <>
      <Section title="Network cable" aside={<Toggle on={p.up !== false} onChange={(v) => change(() => { p.up = v; })} labels={["Connected", "Unplugged"]} />}>
        <p className="dp-note">{linked ? `Plugged into ${net.devices.find((x) => x.id === linked[0])?.name ?? linked[0]} (${linked[1]}).` : "Not plugged into anything."} MAC {p.mac}</p>
      </Section>
      <Section title="IP settings" aside={<Toggle on={auto} onChange={(v) => change(() => { p.dhcp = v; })} labels={["Automatic (DHCP)", "Manual"]} />}>
        {auto ? (
          <div className="dp-row">
            <button type="button" className="dp-btn" onClick={renew}>Get an address</button>
            <span className="dp-note">{msg || (p.ip ? `${p.ip}/${p.prefix} from DHCP` : "No address yet")}</span>
          </div>
        ) : (
          <div className="dp-grid">
            <Field label="IP address / prefix" placeholder="192.168.1.10/24" value={p.ip ? `${p.ip}/${p.prefix}` : ""} valid={cidrOk}
              onCommit={(v) => change(() => { if (!v) { delete p.ip; delete p.prefix; return; } const a = splitAddr(v)!; [p.ip, p.prefix] = a; })} />
            <label className="dp-field"><span>Subnet mask</span><input className="mono" value={p.prefix !== undefined ? prefixToMask(p.prefix) : ""} readOnly tabIndex={-1} /></label>
            <Field label="Default gateway" placeholder="192.168.1.1" value={d.gateway ?? ""} valid={ipOk} onCommit={(v) => change(() => { if (v) d.gateway = v; else delete d.gateway; })} />
          </div>
        )}
        <div className="dp-grid">
          <Field label="DNS server" placeholder="8.8.8.8" value={d.dns ?? ""} valid={ipOk} onCommit={(v) => change(() => { if (v) d.dns = v; else delete d.dns; })} />
        </div>
      </Section>
      {d.kind === "server" && (
        <Section title="Services listening">
          <div className="dp-chips">
            {[[22, "SSH"], [23, "Telnet"], [53, "DNS"], [80, "HTTP"], [443, "HTTPS"], [3306, "MySQL"]].map(([port, n]) => {
              const on = !!d.services?.includes(port as number);
              return <button key={port} type="button" className={on ? "on" : ""} aria-pressed={on}
                onClick={() => change(() => { d.services = on ? (d.services ?? []).filter((x) => x !== port) : [...(d.services ?? []), port as number]; })}>{n} <small>{port}</small></button>;
            })}
          </div>
        </Section>
      )}
      {(d.kind === "server" || d.records) && <DnsRecords d={d} change={change} />}
    </>
  );
}

function DnsRecords({ d, change }: { d: Device; change: (fn: () => void) => void }) {
  const [n, setN] = useState("");
  const [ip, setIp] = useState("");
  const recs = Object.entries(d.records ?? {});
  return (
    <Section title="DNS records (this server answers DNS)">
      {recs.length > 0 && <ul className="dp-list">{recs.map(([k, v]) => <li key={k}><code>{k}</code> → <code>{v}</code><button type="button" className="dp-x" aria-label={`Remove ${k}`} onClick={() => change(() => { const r = { ...(d.records ?? {}) }; delete r[k]; d.records = r; })}>×</button></li>)}</ul>}
      <div className="dp-row">
        <input className="mono" placeholder="intranet.acme.local" value={n} onChange={(e) => setN(e.target.value)} aria-label="Name" />
        <input className="mono" placeholder="192.168.1.80" value={ip} onChange={(e) => setIp(e.target.value)} aria-label="Address" />
        <button type="button" className="dp-btn" disabled={!n.trim() || !isIp(ip)} onClick={() => change(() => { d.records = { ...(d.records ?? {}), [n.trim().toLowerCase()]: ip.trim() }; setN(""); setIp(""); })}>Add</button>
      </div>
    </Section>
  );
}

function RouterSettings({ net, d, change }: { net: Net; d: Device; change: (fn: () => void) => void }) {
  const [rn, setRn] = useState("");
  const [rv, setRv] = useState("");
  return (
    <>
      <Section title="Interfaces">
        <table className="dp-table">
          <thead><tr><th>Port</th><th>Address</th>{d.kind === "router" && <th>NAT</th>}<th>Status</th></tr></thead>
          <tbody>
            {d.ports.map((p) => {
              const other = peer(net, d.id, p.name);
              return (
                <tr key={p.name}>
                  <td><b>{p.name}</b><small>{other ? `→ ${net.devices.find((x) => x.id === other[0])?.name}` : "empty"}</small></td>
                  <td><Field label="" placeholder="10.0.0.1/24" value={p.ip ? `${p.ip}/${p.prefix}` : ""} valid={cidrOk}
                    onCommit={(v) => change(() => { if (!v) { delete p.ip; delete p.prefix; return; } [p.ip, p.prefix] = splitAddr(v)!; })} /></td>
                  {d.kind === "router" && (
                    <td><select value={p.nat ?? ""} onChange={(e) => change(() => { p.nat = (e.target.value || undefined) as typeof p.nat; })} aria-label={`NAT on ${p.name}`}>
                      <option value="">off</option><option value="inside">inside</option><option value="outside">outside</option>
                    </select></td>
                  )}
                  <td><Toggle on={p.up !== false} onChange={(v) => change(() => { p.up = v; })} labels={["up", "down"]} small /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Section>
      <Section title="Routes">
        <ul className="dp-list">
          {d.ports.filter((p) => p.ip && p.prefix !== undefined && p.up !== false).map((p) => <li key={p.name}><code>{networkOf(p.ip!, p.prefix!)}</code> <small>connected on {p.name}</small></li>)}
          {(d.routes ?? []).map((r, i) => (
            <li key={i}><code>{r.net === "0.0.0.0/0" ? "default" : r.net}</code> via <code>{r.via}</code>
              <button type="button" className="dp-x" aria-label="Remove route" onClick={() => change(() => { d.routes = (d.routes ?? []).filter((_, j) => j !== i); })}>×</button></li>
          ))}
        </ul>
        <div className="dp-row">
          <input className={`mono ${rn && rn !== "default" && !cidrOk(rn) ? "bad" : ""}`} placeholder="10.2.0.0/24 or default" value={rn} onChange={(e) => setRn(e.target.value)} aria-label="Destination network" />
          <input className={`mono ${rv && !isIp(rv) ? "bad" : ""}`} placeholder="via 10.0.0.2" value={rv} onChange={(e) => setRv(e.target.value)} aria-label="Next hop" />
          <button type="button" className="dp-btn" disabled={!(rn === "default" || cidrOk(rn)) || !isIp(rv)}
            onClick={() => change(() => { const a = rn === "default" ? (["0.0.0.0", 0] as const) : splitAddr(rn)!; d.routes = [...(d.routes ?? []), { net: networkOf(a[0], a[1]), via: rv.trim() }]; setRn(""); setRv(""); })}>Add route</button>
        </div>
      </Section>
      {d.kind === "router" && <DhcpServer d={d} change={change} />}
      <FirewallRules d={d} change={change} />
    </>
  );
}

function DhcpServer({ d, change }: { d: Device; change: (fn: () => void) => void }) {
  const on = !!d.dhcp && d.dhcp.network !== "0.0.0.0/32";
  const pool = d.dhcp ?? { network: "" };
  return (
    <Section title="DHCP server" aside={<Toggle on={on} onChange={(v) => change(() => {
      if (!v) { delete d.dhcp; return; }
      const p = d.ports.find((x) => x.ip && x.prefix !== undefined);
      d.dhcp = p ? { network: networkOf(p.ip!, p.prefix!), gateway: p.ip } : { network: "192.168.1.0/24" };
    })} labels={["On", "Off"]} />}>
      {on ? (
        <div className="dp-grid">
          <Field label="Hand out addresses in" value={pool.network} valid={cidrOk} onCommit={(v) => change(() => { const a = splitAddr(v)!; d.dhcp = { ...pool, network: networkOf(a[0], a[1]) }; })} />
          <Field label="Gateway to give" value={pool.gateway ?? ""} valid={ipOk} onCommit={(v) => change(() => { d.dhcp = { ...pool, gateway: v || undefined }; })} />
          <Field label="DNS server to give" value={pool.dns ?? ""} valid={ipOk} onCommit={(v) => change(() => { d.dhcp = { ...pool, dns: v || undefined }; })} />
        </div>
      ) : <p className="dp-note">Off: devices on this network must be set up by hand.</p>}
      {on && pool.gateway && !inCidr(pool.gateway, pool.network) && <p className="dp-warn">The gateway isn't inside {pool.network}.</p>}
    </Section>
  );
}

function FirewallRules({ d, change }: { d: Device; change: (fn: () => void) => void }) {
  const blank: Rule = { action: "allow", proto: "tcp", src: "any", dst: "any" };
  const [r, setR] = useState<Rule & { portText?: string }>(blank);
  const rules = d.rules ?? [];
  const okAddr = (v: string) => v === "any" || /^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(v);
  if (d.kind !== "firewall" && !rules.length && !d.policy) {
    return (
      <Section title="Access rules">
        <button type="button" className="dp-btn ghost" onClick={() => change(() => { d.rules = []; d.policy = "allow"; })}>Add access rules to this router</button>
      </Section>
    );
  }
  const policy = d.policy ?? (d.kind === "firewall" ? "deny" : "allow");
  return (
    <Section title="Firewall rules (first match wins)" aside={
      <label className="dp-inline">If nothing matches:
        <select value={policy} onChange={(e) => change(() => { d.policy = e.target.value as "allow" | "deny"; })}><option value="deny">deny</option><option value="allow">allow</option></select>
      </label>
    }>
      <table className="dp-table">
        <thead><tr><th>#</th><th>Action</th><th>Traffic</th><th>From</th><th>To</th><th /></tr></thead>
        <tbody>
          {rules.map((x, i) => (
            <tr key={i} className={x.action}>
              <td>{i + 1}</td><td><b>{x.action}</b></td><td>{x.proto}{x.port ? ` ${x.port}` : ""}</td><td><code>{x.src}</code></td><td><code>{x.dst}</code></td>
              <td><button type="button" className="dp-x" aria-label={`Remove rule ${i + 1}`} onClick={() => change(() => { d.rules = rules.filter((_, j) => j !== i); })}>×</button></td>
            </tr>
          ))}
          <tr className="dp-add">
            <td>+</td>
            <td><select value={r.action} onChange={(e) => setR({ ...r, action: e.target.value as Rule["action"] })} aria-label="Action"><option>allow</option><option>deny</option></select></td>
            <td>
              <select value={r.proto} onChange={(e) => setR({ ...r, proto: e.target.value as Rule["proto"] })} aria-label="Protocol"><option>tcp</option><option>udp</option><option>icmp</option><option>any</option></select>
              {(r.proto === "tcp" || r.proto === "udp") && <input className="mono port" placeholder="port" value={r.portText ?? ""} onChange={(e) => setR({ ...r, portText: e.target.value })} aria-label="Port" />}
            </td>
            <td><input className={`mono ${okAddr(r.src) ? "" : "bad"}`} value={r.src} onChange={(e) => setR({ ...r, src: e.target.value })} aria-label="From" /></td>
            <td><input className={`mono ${okAddr(r.dst) ? "" : "bad"}`} value={r.dst} onChange={(e) => setR({ ...r, dst: e.target.value })} aria-label="To" /></td>
            <td><button type="button" className="dp-btn" disabled={!okAddr(r.src) || !okAddr(r.dst) || (!!r.portText && !(Number(r.portText) > 0 && Number(r.portText) < 65536))}
              onClick={() => change(() => { const port = r.portText ? Number(r.portText) : undefined; d.rules = [...rules, { action: r.action, proto: r.proto, src: r.src, dst: r.dst, ...(port ? { port } : {}) }]; setR(blank); })}>Add</button></td>
          </tr>
        </tbody>
      </table>
    </Section>
  );
}

function SwitchSettings({ net, d, change }: { net: Net; d: Device; change: (fn: () => void) => void }) {
  return (
    <Section title="Ports">
      <table className="dp-table">
        <thead><tr><th>Port</th><th>Plugged into</th><th>VLAN</th><th>Trunk</th><th>Status</th></tr></thead>
        <tbody>
          {d.ports.map((p) => {
            const other = peer(net, d.id, p.name);
            return (
              <tr key={p.name}>
                <td><b>{p.name}</b></td>
                <td><small>{other ? net.devices.find((x) => x.id === other[0])?.name : "—"}</small></td>
                <td><input className="mono vlan" type="number" min={1} max={4094} disabled={p.trunk} value={p.vlan ?? 1}
                  onChange={(e) => { const n = Number(e.target.value); if (n >= 1 && n <= 4094) change(() => { p.vlan = n; }); }} aria-label={`VLAN of ${p.name}`} /></td>
                <td><input type="checkbox" checked={!!p.trunk} onChange={(e) => change(() => { p.trunk = e.target.checked; })} aria-label={`Trunk on ${p.name}`} /></td>
                <td><Toggle on={p.up !== false} onChange={(v) => change(() => { p.up = v; })} labels={["up", "down"]} small /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="dp-note">Ports in the same VLAN can talk; different VLANs are separate networks. A trunk carries every VLAN to another switch.</p>
    </Section>
  );
}

function Toggle({ on, onChange, labels, small }: { on: boolean; onChange: (v: boolean) => void; labels: [string, string]; small?: boolean }) {
  return (
    <button type="button" className={`dp-toggle ${on ? "on" : ""} ${small ? "small" : ""}`} aria-pressed={on} onClick={() => onChange(!on)}>
      <i aria-hidden="true" /><span>{on ? labels[0] : labels[1]}</span>
    </button>
  );
}
