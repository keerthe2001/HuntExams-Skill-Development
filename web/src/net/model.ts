// The network simulator's data model and the small address helpers it needs.
// Everything here is plain data, so a network can be saved, shared and checked in tests.

export type Kind = "pc" | "laptop" | "server" | "switch" | "router" | "firewall" | "internet";
export type Os = "windows" | "linux";

export type Port = {
  name: string;
  mac: string;
  ip?: string;
  prefix?: number;
  up?: boolean; // default true
  dhcp?: boolean; // the address came (or should come) from DHCP
  vlan?: number; // switch access port (default 1)
  trunk?: boolean; // switch port that carries every VLAN
  nat?: "inside" | "outside"; // router NAT side
};

export type Rule = {
  action: "allow" | "deny";
  proto: "any" | "icmp" | "tcp" | "udp";
  src: string; // "any" or a CIDR like 10.0.0.0/24 or a single IP
  dst: string;
  port?: number;
};

export type Route = { net: string; via: string }; // net in CIDR, 0.0.0.0/0 = default

export type DhcpPool = { network: string; gateway?: string; dns?: string; start?: number };

export type WebHost = { name: string; ports: number[] };

export type Device = {
  id: string;
  kind: Kind;
  name: string;
  x: number; // 0-100, % of the canvas width
  y: number; // 0-100, % of the canvas height
  os?: Os;
  ports: Port[];
  gateway?: string;
  dns?: string;
  routes?: Route[];
  dhcp?: DhcpPool; // this device answers DHCP on its segment(s)
  records?: Record<string, string>; // this device is a DNS server: name -> IP
  services?: number[]; // TCP ports something is listening on
  rules?: Rule[]; // firewall rules (also usable on routers as an access list)
  policy?: "allow" | "deny"; // what happens when no rule matches (firewall: deny)
  hosts?: Record<string, WebHost>; // internet: public IP -> site
  vlanNames?: Record<number, string>; // switch: VLAN number -> name
  // Learned while the network runs (not part of the design).
  arp?: Record<string, string>;
  macTable?: Record<string, { port: string; vlan: number }>;
  leases?: Record<string, string>; // DHCP server: mac -> ip
};

export type Link = { a: string; b: string; fiber?: boolean }; // "deviceId:portName"

export type Net = { devices: Device[]; links: Link[] };

// ---------------------------------------------------------------- IPv4 helpers

export function ipToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!;
}

export function intToIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

export function maskOf(prefix: number): number {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

export function prefixToMask(prefix: number): string {
  return intToIp(maskOf(prefix));
}

/** "255.255.255.0" -> 24; null if it isn't a valid mask. */
export function maskToPrefix(mask: string): number | null {
  const n = ipToInt(mask);
  if (n === null) return null;
  const bits = n.toString(2).padStart(32, "0");
  if (!/^1*0*$/.test(bits)) return null;
  return bits.indexOf("0") === -1 ? 32 : bits.indexOf("0");
}

/** "10.0.0.0/24" (or a bare IP = /32) -> [network int, prefix]. */
export function parseCidr(cidr: string): [number, number] | null {
  if (cidr === "any") return [0, 0];
  const [ip, p] = cidr.split("/");
  const n = ipToInt(ip ?? "");
  const prefix = p === undefined ? 32 : Number(p);
  if (n === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  return [(n & maskOf(prefix)) >>> 0, prefix];
}

export function inCidr(ip: string, cidr: string): boolean {
  const n = ipToInt(ip);
  const c = parseCidr(cidr);
  if (n === null || !c) return false;
  return ((n & maskOf(c[1])) >>> 0) === c[0];
}

export function sameSubnet(a: string, b: string, prefix: number): boolean {
  const x = ipToInt(a);
  const y = ipToInt(b);
  if (x === null || y === null) return false;
  const m = maskOf(prefix);
  return ((x & m) >>> 0) === ((y & m) >>> 0);
}

export function networkOf(ip: string, prefix: number): string {
  return `${intToIp((ipToInt(ip)! & maskOf(prefix)) >>> 0)}/${prefix}`;
}

export function broadcastOf(ip: string, prefix: number): string {
  return intToIp(((ipToInt(ip)! & maskOf(prefix)) | (~maskOf(prefix) >>> 0)) >>> 0);
}

/** RFC 1918 private ranges and the 169.254 link-local range: not routable on the internet. */
export function isPrivate(ip: string): boolean {
  return ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16"].some((c) => inCidr(ip, c));
}

export function isIp(s: string): boolean {
  return ipToInt(s) !== null;
}

// ---------------------------------------------------------------- lookups

export const isHost = (d: Device) => d.kind === "pc" || d.kind === "laptop" || d.kind === "server";
export const isL3 = (d: Device) => d.kind === "router" || d.kind === "firewall" || d.kind === "internet";

export function dev(net: Net, id: string): Device | undefined {
  return net.devices.find((d) => d.id === id);
}

export function portOf(d: Device, name: string): Port | undefined {
  return d.ports.find((p) => p.name === name);
}

export function splitEnd(end: string): [string, string] {
  const i = end.indexOf(":");
  return [end.slice(0, i), end.slice(i + 1)];
}

/** The other end of the cable plugged into device:port, if any. */
export function peer(net: Net, id: string, port: string): [string, string] | null {
  const me = `${id}:${port}`;
  for (const l of net.links) {
    if (l.a === me) return splitEnd(l.b);
    if (l.b === me) return splitEnd(l.a);
  }
  return null;
}

export const portUp = (p: Port) => p.up !== false;

/** The device that owns an IP (on an up port), or the internet when it hosts that address. */
export function owner(net: Net, ip: string): { dev: Device; port?: Port } | null {
  for (const d of net.devices) {
    for (const p of d.ports) if (p.ip === ip && portUp(p)) return { dev: d, port: p };
    if (d.kind === "internet" && d.hosts?.[ip]) return { dev: d };
  }
  return null;
}

export function displayPort(d: Device, name: string): string {
  if (isHost(d) && d.os === "windows") return "Ethernet";
  return name;
}

export function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}
