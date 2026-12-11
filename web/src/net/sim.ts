// The network simulator. It follows a packet the way real equipment does:
//   hosts decide "same network, or send to my gateway?", ARP finds the next hop on the local
//   segment (switches pass frames between ports of the same VLAN, trunks carry all VLANs),
//   routers pick the longest matching route, firewalls check rules, NAT rewrites addresses at
//   the internet edge, and every reply has to find its own way back.
// Results include the hops (for animation) and a plain-English explanation of any failure.
import {
  type Device,
  type Net,
  type Port,
  type Rule,
  broadcastOf,
  dev,
  inCidr,
  intToIp,
  ipToInt,
  isHost,
  isIp,
  isPrivate,
  maskOf,
  networkOf,
  parseCidr,
  peer,
  portOf,
  portUp,
  sameSubnet,
} from "./model";

export type Proto = "icmp" | "tcp" | "udp";
export type PacketKind = "arp" | "icmp" | "reply" | "dns" | "dhcp" | "tcp" | "http" | "fail";
export type Hop = { path: string[]; kind: PacketKind; label: string; ok: boolean };

export type FailCode =
  | "no-ip" // the sender has no address
  | "no-gateway" // off-network destination and no default gateway
  | "gw-subnet" // the gateway isn't on the sender's network
  | "arp" // nobody on the local segment has the next-hop address
  | "no-route" // a router has no route for the destination
  | "blocked" // a firewall rule dropped it
  | "ttl" // the packet ran out of hops (traceroute uses this)
  | "not-router" // a host received a packet that wasn't for it (wrong gateway)
  | "no-reply" // it arrived, but the reply couldn't get back
  | "loop"; // routing loop

export type Fail = { code: FailCode; at: string; ip?: string; why: string };

type Packet = { src: string; dst: string; proto: Proto; port?: number; ttl: number };

type NatEntry = { router: string; publicIp: string; orig: string };

export type Forward = {
  ok: boolean;
  at: string; // device where the packet ended (arrived or dropped)
  hops: Hop[];
  routers: { dev: string; ip: string }[]; // routers it went through (ingress address)
  fail?: Fail;
  seenSrc: string; // source address as the receiver sees it (after NAT)
  nat?: NatEntry;
};

const name = (net: Net, id: string) => dev(net, id)?.name ?? id;

// ---------------------------------------------------------------- layer 2

type Step = { dev: string; in?: string; out?: string };
type End = { dev: Device; port: Port; steps: Step[] };

/** Everything reachable at layer 2 from device:port (through switches, respecting VLANs). */
export function segment(net: Net, from: Device, portName: string): End[] {
  const start = portOf(from, portName);
  if (!start || !portUp(start)) return [];
  const out: End[] = [];
  const seen = new Set<string>();
  // Queue items: we are leaving device `at` through `port`, carrying `vlan` (null = untagged).
  const queue: { at: string; port: string; vlan: number | null; steps: Step[] }[] = [
    { at: from.id, port: portName, vlan: null, steps: [{ dev: from.id, out: portName }] },
  ];
  while (queue.length) {
    const q = queue.shift()!;
    const p = peer(net, q.at, q.port);
    if (!p) continue;
    const d = dev(net, p[0]);
    const inPort = d && portOf(d, p[1]);
    if (!d || !inPort || !portUp(inPort)) continue;
    if (d.kind !== "switch") {
      out.push({ dev: d, port: inPort, steps: [...q.steps, { dev: d.id, in: inPort.name }] });
      continue;
    }
    // Inside a switch: which VLAN is this frame in?
    const vlan = inPort.trunk ? (q.vlan ?? 1) : (inPort.vlan ?? 1);
    if (!inPort.trunk && q.vlan !== null && q.vlan !== vlan) continue; // tagged frame on an access port
    const key = `${d.id}/${vlan}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const o of d.ports) {
      if (o.name === inPort.name || !portUp(o)) continue;
      if (!o.trunk && (o.vlan ?? 1) !== vlan) continue;
      queue.push({
        at: d.id,
        port: o.name,
        vlan: o.trunk ? vlan : null,
        steps: [...q.steps, { dev: d.id, in: inPort.name, out: o.name }],
      });
    }
  }
  return out;
}

/** ARP: find who on this segment answers for `ip`, and learn MAC addresses on the way. */
function arp(net: Net, from: Device, portName: string, ip: string): End | null {
  const target = segment(net, from, portName).find((e) => e.port.ip === ip && e.port.prefix !== undefined);
  if (!target) return null;
  const myPort = portOf(from, portName)!;
  from.arp = { ...(from.arp ?? {}), [ip]: target.port.mac };
  if (myPort.ip) target.dev.arp = { ...(target.dev.arp ?? {}), [myPort.ip]: myPort.mac };
  for (const s of target.steps) {
    const sw = dev(net, s.dev);
    if (sw?.kind === "switch" && s.in && s.out) {
      const vlanIn = portOf(sw, s.in)!;
      const vlan = vlanIn.trunk ? 1 : (vlanIn.vlan ?? 1);
      sw.macTable = { ...(sw.macTable ?? {}), [myPort.mac]: { port: s.in, vlan }, [target.port.mac]: { port: s.out, vlan } };
    }
  }
  return target;
}

// ---------------------------------------------------------------- layer 3 decisions

type Egress = { port: Port; nextHop: string };

function hostEgress(d: Device, dst: string): Egress | Fail {
  const port = d.ports.find((p) => p.ip && p.prefix !== undefined && portUp(p));
  if (!port) return { code: "no-ip", at: d.id, why: `${d.name} has no IP address, so it can't send anything.` };
  if (sameSubnet(port.ip!, dst, port.prefix!)) return { port, nextHop: dst };
  if (!d.gateway) {
    return { code: "no-gateway", at: d.id, why: `${dst} is on a different network and ${d.name} has no default gateway.` };
  }
  if (!sameSubnet(port.ip!, d.gateway, port.prefix!)) {
    return { code: "gw-subnet", at: d.id, why: `${d.name}'s gateway ${d.gateway} isn't on its own network (${networkOf(port.ip!, port.prefix!)}).` };
  }
  return { port, nextHop: d.gateway };
}

/** Longest-prefix match over connected networks and static routes. */
export function lookup(d: Device, dst: string): (Egress & { prefix: number; how: "connected" | "static" }) | null {
  let best: (Egress & { prefix: number; how: "connected" | "static" }) | null = null;
  for (const p of d.ports) {
    if (!p.ip || p.prefix === undefined || !portUp(p)) continue;
    if (sameSubnet(p.ip, dst, p.prefix) && (!best || p.prefix > best.prefix)) {
      best = { port: p, nextHop: dst, prefix: p.prefix, how: "connected" };
    }
  }
  for (const r of d.routes ?? []) {
    const c = parseCidr(r.net);
    if (!c || !inCidr(dst, r.net)) continue;
    const via = d.ports.find((p) => p.ip && p.prefix !== undefined && portUp(p) && sameSubnet(p.ip, r.via, p.prefix));
    if (via && (!best || c[1] > best.prefix)) best = { port: via, nextHop: r.via, prefix: c[1], how: "static" };
  }
  return best;
}

function ruleMatches(r: Rule, pkt: Packet): boolean {
  if (r.proto !== "any" && r.proto !== pkt.proto) return false;
  if (r.src !== "any" && !inCidr(pkt.src, r.src)) return false;
  if (r.dst !== "any" && !inCidr(pkt.dst, r.dst)) return false;
  if (r.port !== undefined && r.port !== pkt.port) return false;
  return true;
}

/** Firewall decision: first matching rule wins, otherwise the device's policy. */
export function filter(d: Device, pkt: { src: string; dst: string; proto: Proto; port?: number }): { allow: boolean; rule?: number } {
  const rules = d.rules ?? [];
  const i = rules.findIndex((r) => ruleMatches(r, { ...pkt, ttl: 1 }));
  if (i >= 0) return { allow: rules[i]!.action === "allow", rule: i + 1 };
  const policy = d.policy ?? (d.kind === "firewall" ? "deny" : "allow");
  return { allow: policy === "allow" };
}

const describe = (p: Packet) => (p.proto === "icmp" ? "ping" : `${p.proto.toUpperCase()} ${p.port}`);

/** Carry one packet from a device towards pkt.dst, hop by hop. */
export function forward(
  net: Net,
  fromId: string,
  pkt: Packet,
  opts: { kind: PacketKind; label: string; reply?: { nat?: NatEntry; stateful?: boolean } } = { kind: "icmp", label: "ping" },
): Forward {
  const hops: Hop[] = [];
  const routers: { dev: string; ip: string }[] = [];
  let cur = dev(net, fromId)!;
  let nat: NatEntry | undefined;
  const seenAt = new Map<string, number>();
  const fail = (f: Fail): Forward => {
    hops.push({ path: [cur.id], kind: "fail", label: "✗", ok: false });
    return { ok: false, at: cur.id, hops, routers, fail: f, seenSrc: pkt.src, nat };
  };
  for (let step = 0; step < 40; step++) {
    const visits = (seenAt.get(cur.id) ?? 0) + 1;
    seenAt.set(cur.id, visits);
    if (visits > 3) return fail({ code: "loop", at: cur.id, why: "The routes point in a circle (a routing loop), so the packet never arrives." });
    // Arrived?
    const owns = cur.ports.some((p) => p.ip === pkt.dst && portUp(p)) || (cur.kind === "internet" && !!cur.hosts?.[pkt.dst]);
    if (owns) {
      const back = opts.reply?.nat;
      if (back && back.router === cur.id && back.publicIp === pkt.dst) {
        pkt = { ...pkt, dst: back.orig }; // NAT: the reply goes back to the private address
      } else {
        return { ok: true, at: cur.id, hops, routers, seenSrc: pkt.src, nat };
      }
    }
    let eg: Egress;
    if (isHost(cur) || cur.kind === "switch") {
      if (step > 0) return fail({ code: "not-router", at: cur.id, why: `${cur.name} isn't a router: it received a packet for ${pkt.dst} and dropped it. Check the gateway address.` });
      const e = hostEgress(cur, pkt.dst);
      if ("code" in e) return fail(e);
      eg = e;
    } else {
      if (step > 0) {
        pkt = { ...pkt, ttl: pkt.ttl - 1 };
        if (pkt.ttl <= 0) return fail({ code: "ttl", at: cur.id, ip: routers[routers.length - 1]?.ip, why: "Time to live ran out." });
      }
      if (step > 0 && !opts.reply?.stateful && (cur.rules?.length || cur.kind === "firewall")) {
        const f = filter(cur, pkt);
        if (!f.allow) {
          return fail({
            code: "blocked",
            at: cur.id,
            why: f.rule ? `${cur.name} rule ${f.rule} blocks ${describe(pkt)} to ${pkt.dst}.` : `${cur.name} blocks ${describe(pkt)} to ${pkt.dst}: no rule allows it (default: deny).`,
          });
        }
      }
      if (cur.kind === "internet" && isPrivate(pkt.dst)) {
        return fail({ code: "no-route", at: cur.id, why: `Private addresses like ${pkt.dst} can't travel across the internet. The router at the edge needs NAT.` });
      }
      const r = lookup(cur, pkt.dst);
      if (!r) return fail({ code: "no-route", at: cur.id, why: `${cur.name} has no route to ${pkt.dst}.` });
      eg = r;
      // NAT at the internet edge: private source addresses become the router's public one.
      if (eg.port.nat === "outside" && !opts.reply && isPrivate(pkt.src) && eg.port.ip) {
        nat = { router: cur.id, publicIp: eg.port.ip, orig: pkt.src };
        pkt = { ...pkt, src: eg.port.ip };
      }
    }
    const known = !!cur.arp?.[eg.nextHop];
    const target = arp(net, cur, eg.port.name, eg.nextHop);
    if (!target) {
      const why =
        eg.nextHop === pkt.dst
          ? `Nobody on ${cur.name}'s network answers for ${eg.nextHop} (ARP got no reply). Is it switched on, plugged in and in the same VLAN?`
          : `${cur.name} can't reach its next hop ${eg.nextHop} (ARP got no reply).`;
      return fail({ code: "arp", at: cur.id, ip: eg.nextHop, why });
    }
    const path = target.steps.map((s) => s.dev);
    if (!known && !opts.reply) {
      // First contact: ARP asks the whole network "who has this address?" and gets one answer.
      hops.push({ path, kind: "arp", label: `Who has ${eg.nextHop}?`, ok: true });
      hops.push({ path: [...path].reverse(), kind: "arp", label: "I do", ok: true });
    }
    hops.push({ path, kind: opts.kind, label: opts.label, ok: true });
    cur = target.dev;
    if (cur.kind !== "switch" && !isHost(cur) && target.port.ip) routers.push({ dev: cur.id, ip: target.port.ip });
  }
  return fail({ code: "loop", at: cur.id, why: "The packet went round too many routers." });
}

// ---------------------------------------------------------------- round trips

export type Trip = {
  ok: boolean;
  hops: Hop[];
  fail?: Fail;
  replyFail?: Fail;
  replier?: string;
  routers: { dev: string; ip: string }[];
  ttlBack: number;
};

export function sourceIp(d: Device): string | undefined {
  return d.ports.find((p) => p.ip && p.prefix !== undefined && portUp(p))?.ip;
}

/** The address a device sends from: a host's own, a router's interface facing the destination. */
export function originIp(d: Device, dst: string): string {
  if (isHost(d)) return sourceIp(d) ?? "0.0.0.0";
  return lookup(d, dst)?.port.ip ?? sourceIp(d) ?? "0.0.0.0";
}

const startTtl = (d: Device) => (isHost(d) ? (d.os === "windows" ? 128 : 64) : 255);

/** A packet there and its reply back. */
export function roundTrip(net: Net, fromId: string, dst: string, proto: Proto = "icmp", port?: number, ttl = 64): Trip {
  const from = dev(net, fromId)!;
  const src = originIp(from, dst);
  const kind: PacketKind = proto === "icmp" ? "icmp" : port === 53 ? "dns" : port === 80 || port === 443 ? "http" : "tcp";
  const label = proto === "icmp" ? "ping" : port === 53 ? "DNS?" : `:${port}`;
  const there = forward(net, fromId, { src, dst, proto, port, ttl }, { kind, label });
  if (!there.ok) return { ok: false, hops: there.hops, fail: there.fail, routers: there.routers, ttlBack: 0 };
  const replier = dev(net, there.at)!;
  const back = forward(
    net,
    replier.id,
    { src: dst, dst: there.seenSrc, proto, port, ttl: startTtl(replier) },
    { kind: "reply", label: proto === "icmp" ? "reply" : "✓", reply: { nat: there.nat, stateful: true } },
  );
  const home = back.ok && back.at === fromId;
  if (!home) {
    const why =
      back.fail?.why ??
      `The reply from ${replier.name} went to ${back.at === fromId ? "" : name(net, back.at)} instead of ${from.name}.`;
    return {
      ok: false,
      hops: [...there.hops, ...back.hops],
      replyFail: { code: "no-reply", at: back.at, why: `It reached ${replier.name}, but the reply couldn't get back: ${why}` },
      replier: replier.id,
      routers: there.routers,
      ttlBack: 0,
    };
  }
  return { ok: true, hops: [...there.hops, ...back.hops], replier: replier.id, routers: there.routers, ttlBack: startTtl(replier) - back.routers.length };
}

/** traceroute: the routers on the way, one TTL at a time. */
export function trace(net: Net, fromId: string, dst: string): { hops: { ip: string | null; name?: string }[]; done: boolean; fail?: Fail; anim: Hop[] } {
  const from = dev(net, fromId)!;
  const src = originIp(from, dst);
  const out: { ip: string | null; name?: string }[] = [];
  let anim: Hop[] = [];
  for (let ttl = 1; ttl <= 30; ttl++) {
    const f = forward(clonePlain(net), fromId, { src, dst, proto: "icmp", ttl }, { kind: "icmp", label: `TTL ${ttl}` });
    anim = f.hops;
    if (f.ok) {
      const back = roundTrip(net, fromId, dst);
      const at = dev(net, f.at)!;
      // A site on the internet sits behind the provider's router: show that hop too.
      const isp = at.kind === "internet" && at.hosts?.[dst] ? at.ports.find((p) => p.ip)?.ip : undefined;
      if (isp && !out.some((h) => h.ip === isp)) out.push({ ip: isp, name: at.name });
      out.push(back.ok ? { ip: dst, name: at.hosts?.[dst]?.name ?? name(net, f.at) } : { ip: null });
      return { hops: out, done: back.ok, anim: back.hops, fail: back.fail ?? back.replyFail };
    }
    if (f.fail?.code === "ttl") {
      const r = f.routers[f.routers.length - 1];
      out.push(r ? { ip: r.ip, name: name(net, r.dev) } : { ip: null });
      continue;
    }
    out.push({ ip: null });
    return { hops: out, done: false, fail: f.fail, anim };
  }
  return { hops: out, done: false, anim };
}

function clonePlain(net: Net): Net {
  return JSON.parse(JSON.stringify(net)) as Net;
}

// ---------------------------------------------------------------- services

/** DHCP: DISCOVER on the local segment, OFFER, REQUEST, ACK. Changes the host's settings. */
export function dhcp(net: Net, id: string): { ok: boolean; hops: Hop[]; ip?: string; why: string; server?: string } {
  const host = dev(net, id)!;
  const port = host.ports[0];
  if (!port) return { ok: false, hops: [], why: `${host.name} has no network port.` };
  const ends = segment(net, host, port.name);
  const srv = ends.find((e) => e.dev.dhcp && e.port.ip && e.port.prefix !== undefined && inCidr(e.port.ip, e.dev.dhcp.network));
  if (!srv) {
    port.dhcp = true;
    if (host.os === "windows") {
      // Windows gives itself an automatic private (APIPA) address when nobody answers.
      const [x, y] = port.mac.split(":").slice(-2).map((h) => parseInt(h, 16));
      port.ip = `169.254.${(x! % 254) + 1}.${(y! % 254) + 1}`;
      port.prefix = 16;
    } else {
      delete port.ip;
      delete port.prefix;
    }
    delete host.gateway;
    const path = ends.length ? ends[0]!.steps.map((s) => s.dev) : [host.id];
    return { ok: false, hops: [{ path, kind: "dhcp", label: "DISCOVER", ok: false }], why: "No DHCP server answered on this network." };
  }
  const pool = srv.dev.dhcp!;
  const [net0, prefix] = parseCidr(pool.network)!;
  const taken = new Set<string>();
  for (const d of net.devices) for (const p of d.ports) if (p.ip && d.id !== host.id) taken.add(p.ip);
  srv.dev.leases = srv.dev.leases ?? {};
  let ip = srv.dev.leases[port.mac];
  if (!ip || taken.has(ip)) {
    ip = undefined;
    const size = 2 ** (32 - prefix);
    for (let i = pool.start ?? 100; i < size - 1; i++) {
      const cand = intToIp(net0 + i);
      if (!taken.has(cand) && !Object.values(srv.dev.leases).includes(cand)) {
        ip = cand;
        break;
      }
    }
  }
  if (!ip) return { ok: false, hops: [], why: "The DHCP pool is full." };
  srv.dev.leases[port.mac] = ip;
  port.ip = ip;
  port.prefix = prefix;
  port.dhcp = true;
  if (pool.gateway) host.gateway = pool.gateway;
  else delete host.gateway;
  if (pool.dns) host.dns = pool.dns;
  const path = srv.steps.map((s) => s.dev);
  const rev = [...path].reverse();
  return {
    ok: true,
    ip,
    server: srv.dev.id,
    why: `${srv.dev.name} leased ${ip}/${prefix}${pool.gateway ? `, gateway ${pool.gateway}` : ""}${pool.dns ? `, DNS ${pool.dns}` : ""}.`,
    hops: [
      { path, kind: "dhcp", label: "DISCOVER", ok: true },
      { path: rev, kind: "dhcp", label: "OFFER", ok: true },
      { path, kind: "dhcp", label: "REQUEST", ok: true },
      { path: rev, kind: "dhcp", label: "ACK", ok: true },
    ],
  };
}

export type Lookup = { ok: boolean; ip?: string; server?: string; serverName?: string; hops: Hop[]; why: string; code?: "no-dns" | "timeout" | "nxdomain" };

function answer(server: Device, nameQ: string): string | undefined {
  if (server.records?.[nameQ]) return server.records[nameQ];
  if (server.kind === "internet") {
    for (const [ip, h] of Object.entries(server.hosts ?? {})) if (h.name === nameQ) return ip;
  }
  return undefined;
}

/** DNS: ask the configured server (which may ask its own upstream server). */
export function resolve(net: Net, fromId: string, q: string): Lookup {
  const host = dev(net, fromId)!;
  if (isIp(q)) return { ok: true, ip: q, hops: [], why: "" };
  const nameQ = q.toLowerCase().replace(/\.$/, "");
  if (!host.dns) return { ok: false, hops: [], why: `${host.name} has no DNS server set.`, code: "no-dns" };
  const trip = roundTrip(net, fromId, host.dns, "udp", 53);
  if (!trip.ok) return { ok: false, hops: trip.hops, server: host.dns, why: (trip.fail ?? trip.replyFail)!.why, code: "timeout" };
  const srvOwner = net.devices.find((d) => d.ports.some((p) => p.ip === host.dns) || d.hosts?.[host.dns!]);
  const server = srvOwner!;
  const isResolver = server.records || server.services?.includes(53) || server.hosts?.[host.dns]?.ports.includes(53);
  if (!isResolver) return { ok: false, hops: trip.hops, server: host.dns, why: `${server.name} isn't a DNS server (nothing listens on port 53).`, code: "timeout" };
  let ip = answer(server, nameQ);
  let hops = trip.hops;
  if (!ip && server.kind !== "internet" && server.dns) {
    // Forward to the upstream resolver (like a company DNS server asking a public one).
    const up = resolve(net, server.id, nameQ);
    hops = [...hops, ...up.hops];
    if (up.ok) ip = up.ip;
  }
  const serverName = server.kind === "internet" ? server.hosts?.[host.dns]?.name ?? host.dns : server.name;
  if (!ip) return { ok: false, hops, server: host.dns, serverName, why: `${serverName} doesn't know ${nameQ}.`, code: "nxdomain" };
  return { ok: true, ip, hops, server: host.dns, serverName, why: `${serverName} says ${nameQ} is ${ip}.` };
}

export type Connect = { ok: boolean; state: "open" | "refused" | "timeout" | "unreachable" | "no-dns"; hops: Hop[]; why: string; ip?: string };

/** TCP connect to ip-or-name:port (telnet, nc, curl). */
export function connect(net: Net, fromId: string, target: string, port: number): Connect {
  const r = resolve(net, fromId, target);
  if (!r.ok) return { ok: false, state: "no-dns", hops: r.hops, why: r.why };
  const ip = r.ip!;
  const there = forward(clonePlain(net), fromId, { src: originIp(dev(net, fromId)!, ip), dst: ip, proto: "tcp", port, ttl: 64 }, { kind: "tcp", label: `SYN :${port}` });
  if (!there.ok) {
    const st = there.fail?.code === "blocked" || there.fail?.code === "arp" ? "timeout" : "unreachable";
    return { ok: false, state: st, hops: [...r.hops, ...there.hops], why: there.fail!.why, ip };
  }
  const srv = dev(net, there.at)!;
  const listening = srv.kind === "internet" ? !!srv.hosts?.[ip]?.ports.includes(port) : !!srv.services?.includes(port);
  const trip = roundTrip(net, fromId, ip, "tcp", port);
  const hops = [...r.hops, ...trip.hops];
  if (!trip.ok) return { ok: false, state: "timeout", hops, why: (trip.replyFail ?? trip.fail)!.why, ip };
  if (!listening) {
    const who = srv.kind === "internet" ? srv.hosts?.[ip]?.name ?? ip : srv.name;
    return { ok: false, state: "refused", hops, why: `${who} answered, but nothing listens on port ${port} (connection refused).`, ip };
  }
  return { ok: true, state: "open", hops, why: `Connected to ${ip} on port ${port}.`, ip };
}

// ---------------------------------------------------------------- small helpers used by terminals

export { broadcastOf, maskOf, ipToInt };
