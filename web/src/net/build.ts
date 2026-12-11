// Turns the short topology description used in lessons into a full network.
//
//   devices:
//     - {id: pc1, kind: pc, x: 15, y: 50, os: windows, ip: 192.168.1.10/24, gw: 192.168.1.1}
//     - {id: sw1, kind: switch, x: 50, y: 50}
//     - {id: r1, kind: router, x: 85, y: 50, ports: [{name: g0/0, ip: 192.168.1.1/24}]}
//   links: ["pc1 sw1", "sw1 r1:g0/0"]
//
// A link end without ":port" takes the device's first free port.
import { type Device, type Kind, type Link, type Net, type Os, type Port, type Route, maskToPrefix } from "./model";

export type PortSpec = Partial<Omit<Port, "ip" | "prefix" | "mac">> & { name: string; ip?: string };
export type DeviceSpec = {
  id: string;
  kind: Kind;
  name?: string;
  x: number;
  y: number;
  os?: Os;
  ip?: string; // hosts: "192.168.1.10/24" or "dhcp"
  gw?: string;
  dns?: string;
  ports?: PortSpec[] | number;
  routes?: Route[];
  dhcp?: Device["dhcp"];
  records?: Record<string, string>;
  services?: number[];
  rules?: Device["rules"];
  policy?: Device["policy"];
  hosts?: Device["hosts"];
  vlans?: Record<string, number>; // switch: port -> access VLAN
  trunks?: string[]; // switch: trunk ports
};
export type NetSpec = { devices: DeviceSpec[]; links?: (string | Link)[] };

const DEFAULT_PORTS: Record<Kind, (n: number) => string[]> = {
  pc: () => ["eth0"],
  laptop: () => ["eth0"],
  server: () => ["eth0"],
  switch: (n) => Array.from({ length: n }, (_, i) => `fa0/${i + 1}`),
  router: (n) => Array.from({ length: n }, (_, i) => `g0/${i}`),
  firewall: () => ["lan", "wan", "dmz"],
  internet: () => ["isp"],
};

const NAMES: Record<Kind, string> = {
  pc: "PC", laptop: "Laptop", server: "Server", switch: "Switch", router: "Router", firewall: "Firewall", internet: "Internet",
};

export function mac(devIndex: number, portIndex: number): string {
  const b = [0x00, 0x1a, 0x2b, (devIndex >> 8) & 255, devIndex & 255, portIndex & 255];
  return b.map((x) => x.toString(16).padStart(2, "0")).join(":");
}

/** "192.168.1.10/24" or "192.168.1.10 255.255.255.0" -> [ip, prefix]. */
export function splitAddr(addr: string): [string, number] | null {
  const [ip, rest] = addr.trim().split(/[/\s]+/);
  if (!ip || rest === undefined) return null;
  const prefix = rest.includes(".") ? maskToPrefix(rest) : Number(rest);
  if (prefix === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  return [ip, prefix];
}

export function buildNet(spec: NetSpec): Net {
  const perKind: Partial<Record<Kind, number>> = {};
  const devices: Device[] = spec.devices.map((s, di) => {
    perKind[s.kind] = (perKind[s.kind] ?? 0) + 1;
    const count = typeof s.ports === "number" ? s.ports : s.kind === "switch" ? 8 : s.kind === "router" ? 3 : 1;
    const listed = Array.isArray(s.ports) ? s.ports : [];
    const names = [...listed.map((p) => p.name), ...DEFAULT_PORTS[s.kind](count).filter((n) => !listed.some((p) => p.name === n))];
    const ports: Port[] = names.map((name, pi) => {
      const ps = listed.find((p) => p.name === name);
      const port: Port = { name, mac: mac(di + 1, pi + 1) };
      if (ps) {
        const { ip, name: _n, ...rest } = ps;
        Object.assign(port, rest);
        if (ip === "dhcp") port.dhcp = true;
        else if (ip) {
          const a = splitAddr(ip);
          if (a) [port.ip, port.prefix] = a;
        }
      }
      if (s.kind === "switch") {
        if (s.vlans?.[name]) port.vlan = s.vlans[name];
        if (s.trunks?.includes(name)) port.trunk = true;
      }
      return port;
    });
    if ((s.kind === "pc" || s.kind === "laptop" || s.kind === "server") && s.ip) {
      const p = ports[0]!;
      if (s.ip === "dhcp") p.dhcp = true;
      else {
        const a = splitAddr(s.ip);
        if (a) [p.ip, p.prefix] = a;
      }
    }
    const d: Device = {
      id: s.id,
      kind: s.kind,
      name: s.name ?? (s.kind === "internet" ? "Internet" : `${NAMES[s.kind]}${perKind[s.kind]}`),
      x: s.x,
      y: s.y,
      ports,
    };
    if (s.kind === "pc" || s.kind === "laptop" || s.kind === "server") d.os = s.os ?? (s.kind === "server" ? "linux" : "windows");
    if (s.gw) d.gateway = s.gw;
    if (s.dns) d.dns = s.dns;
    if (s.routes) d.routes = s.routes.map((r) => ({ ...r }));
    if (s.dhcp) d.dhcp = { ...s.dhcp };
    if (s.records) d.records = { ...s.records };
    if (s.services) d.services = [...s.services];
    if (s.rules) d.rules = s.rules.map((r) => ({ ...r }));
    if (s.policy) d.policy = s.policy;
    else if (s.kind === "firewall") d.policy = "deny";
    if (s.hosts) d.hosts = JSON.parse(JSON.stringify(s.hosts)) as Device["hosts"];
    return d;
  });

  const net: Net = { devices, links: [] };
  const used = new Set<string>();
  const take = (end: string): string => {
    if (end.includes(":")) {
      used.add(end);
      return end;
    }
    const d = devices.find((x) => x.id === end);
    if (!d) throw new Error(`link to unknown device ${end}`);
    const free = d.ports.find((p) => !used.has(`${d.id}:${p.name}`));
    if (!free) throw new Error(`${end} has no free port`);
    const e = `${d.id}:${free.name}`;
    used.add(e);
    return e;
  };
  // Explicit ports first, so automatic ones never steal them.
  const raw = (spec.links ?? []).map((l) => (typeof l === "string" ? l.trim().split(/\s+/) : [l.a, l.b, l.fiber ? "fiber" : ""]));
  for (const [a, b] of raw) for (const e of [a, b]) if (e?.includes(":")) used.add(e);
  for (const [a, b, kind] of raw) {
    net.links.push({ a: take(a!), b: take(b!), ...(kind === "fiber" ? { fiber: true } : {}) });
  }
  return net;
}

/** A free port on a device (adding one to hosts/routers when needed). */
export function freePort(net: Net, d: Device): string | null {
  const busy = new Set(net.links.flatMap((l) => [l.a, l.b]));
  const p = d.ports.find((x) => !busy.has(`${d.id}:${x.name}`));
  return p ? p.name : null;
}
