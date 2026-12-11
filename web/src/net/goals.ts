// Lab goals: each one is checked against the learner's current network, on a copy, so
// checking never changes anything.
import { type Net, clone, dev, inCidr, peer, portUp } from "./model";
import { connect, resolve, roundTrip } from "./sim";

export type Goal = {
  text: string;
  ping?: { from: string; to: string; ok?: boolean }; // to: IP or name
  tcp?: { from: string; to: string; port: number; ok?: boolean };
  dns?: { from: string; name: string; ok?: boolean };
  ip?: { dev: string; in?: string }; // has an address (inside a network, optionally)
  gateway?: { dev: string; is: string };
  link?: { a: string; b: string }; // a cable between two devices
  vlan?: { dev: string; port: string; is: number };
  arp?: { dev: string; ip: string }; // the device has learned this neighbour's MAC address
};

export type GoalState = { met: boolean; why: string };

export function checkGoal(net0: Net, g: Goal): GoalState {
  const net = clone(net0);
  if (g.ping) {
    const want = g.ping.ok ?? true;
    let ip = g.ping.to;
    if (!/^\d/.test(ip)) {
      const r = resolve(net, g.ping.from, ip);
      if (!r.ok) return { met: !want, why: r.why };
      ip = r.ip!;
    }
    const t = roundTrip(net, g.ping.from, ip);
    return { met: t.ok === want, why: t.ok ? "Replies come back." : (t.fail ?? t.replyFail)!.why };
  }
  if (g.tcp) {
    const want = g.tcp.ok ?? true;
    const c = connect(net, g.tcp.from, g.tcp.to, g.tcp.port);
    return { met: c.ok === want, why: c.why };
  }
  if (g.dns) {
    const want = g.dns.ok ?? true;
    const r = resolve(net, g.dns.from, g.dns.name);
    return { met: r.ok === want, why: r.why };
  }
  if (g.ip) {
    const d = dev(net, g.ip.dev);
    const p = d?.ports.find((x) => x.ip && x.prefix !== undefined && portUp(x));
    if (!p) return { met: false, why: `${d?.name ?? g.ip.dev} has no IP address yet.` };
    if (g.ip.in && !inCidr(p.ip!, g.ip.in)) return { met: false, why: `${p.ip} isn't inside ${g.ip.in}.` };
    return { met: true, why: `${d!.name} has ${p.ip}/${p.prefix}.` };
  }
  if (g.gateway) {
    const d = dev(net, g.gateway.dev);
    return { met: d?.gateway === g.gateway.is, why: d?.gateway ? `Gateway is ${d.gateway}.` : "No gateway set." };
  }
  if (g.link) {
    const d = dev(net, g.link.a);
    const ok = !!d?.ports.some((p) => peer(net, d.id, p.name)?.[0] === g.link!.b);
    return { met: ok, why: ok ? "Connected." : "Not connected yet." };
  }
  if (g.vlan) {
    const d = dev(net, g.vlan.dev);
    const p = d?.ports.find((x) => x.name === g.vlan!.port);
    return { met: !!p && !p.trunk && (p.vlan ?? 1) === g.vlan.is, why: p ? `Port is in VLAN ${p.trunk ? "trunk" : (p.vlan ?? 1)}.` : "No such port." };
  }
  if (g.arp) {
    const d = dev(net, g.arp.dev);
    const ok = !!d?.arp?.[g.arp.ip];
    return { met: ok, why: ok ? `${d!.name} knows ${g.arp.ip} is ${d!.arp![g.arp.ip]}.` : `${d?.name ?? g.arp.dev} hasn't talked to ${g.arp.ip} yet, so its ARP table has no entry.` };
  }
  return { met: false, why: "Unknown goal." };
}

export const allMet = (net: Net, goals: Goal[]) => goals.every((g) => checkGoal(net, g).met);
