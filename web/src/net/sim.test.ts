import { describe, expect, it } from "vitest";

import { type NetSpec, buildNet } from "./build";
import { checkGoal } from "./goals";
import { type Net, dev } from "./model";
import { connect, dhcp, resolve, roundTrip, trace } from "./sim";
import { newShell, run } from "./terminal";

const lan = (): NetSpec => ({
  devices: [
    { id: "pc1", kind: "pc", x: 10, y: 50, ip: "192.168.1.10/24", gw: "192.168.1.1" },
    { id: "pc2", kind: "pc", x: 30, y: 50, ip: "192.168.1.20/24", gw: "192.168.1.1" },
    { id: "sw1", kind: "switch", x: 50, y: 50 },
  ],
  links: ["pc1 sw1", "pc2 sw1"],
});

const twoLans = (): NetSpec => ({
  devices: [
    { id: "pc1", kind: "pc", x: 10, y: 50, ip: "192.168.1.10/24", gw: "192.168.1.1" },
    { id: "sw1", kind: "switch", x: 30, y: 50 },
    { id: "r1", kind: "router", x: 50, y: 50, ports: [{ name: "g0/0", ip: "192.168.1.1/24" }, { name: "g0/1", ip: "192.168.2.1/24" }] },
    { id: "sw2", kind: "switch", x: 70, y: 50 },
    { id: "pc2", kind: "pc", os: "linux", x: 90, y: 50, ip: "192.168.2.20/24", gw: "192.168.2.1" },
  ],
  links: ["pc1 sw1", "sw1 r1:g0/0", "r1:g0/1 sw2", "sw2 pc2"],
});

const sh = (net: Net, id: string) => {
  const d = dev(net, id)!;
  const s = newShell(d);
  return (line: string) => run(net, d, s, line).lines.join("\n");
};

describe("layer 2: one switch", () => {
  it("pings a neighbour and learns its MAC", () => {
    const net = buildNet(lan());
    expect(roundTrip(net, "pc1", "192.168.1.20").ok).toBe(true);
    expect(dev(net, "pc1")!.arp!["192.168.1.20"]).toBe(dev(net, "pc2")!.ports[0]!.mac);
    expect(Object.keys(dev(net, "sw1")!.macTable!)).toHaveLength(2);
    expect(sh(net, "pc1")("ping 192.168.1.20")).toContain("Reply from 192.168.1.20: bytes=32");
  });

  it("an unplugged or switched-off port means no ARP reply", () => {
    const net = buildNet(lan());
    dev(net, "pc2")!.ports[0]!.up = false;
    const t = roundTrip(net, "pc1", "192.168.1.20");
    expect(t.fail?.code).toBe("arp");
    expect(sh(net, "pc1")("ping 192.168.1.20")).toContain("Destination host unreachable");
  });

  it("a different network with no gateway fails before sending", () => {
    const net = buildNet(lan());
    delete dev(net, "pc1")!.gateway;
    expect(roundTrip(net, "pc1", "10.0.0.5").fail?.code).toBe("no-gateway");
    expect(sh(net, "pc1")("ping 10.0.0.5")).toContain("General failure");
  });

  it("VLANs split one switch into separate networks; a trunk carries them", () => {
    const net = buildNet({
      devices: [
        { id: "a", kind: "pc", x: 0, y: 0, ip: "10.0.10.1/24" },
        { id: "b", kind: "pc", x: 0, y: 0, ip: "10.0.10.2/24" },
        { id: "sw1", kind: "switch", x: 0, y: 0, vlans: { "fa0/1": 10, "fa0/2": 20 }, trunks: ["fa0/8"] },
        { id: "sw2", kind: "switch", x: 0, y: 0, vlans: { "fa0/1": 10 }, trunks: ["fa0/8"] },
      ],
      links: ["a sw1:fa0/1", "b sw1:fa0/2", "sw1:fa0/8 sw2:fa0/8"],
    });
    expect(roundTrip(net, "a", "10.0.10.2").ok).toBe(false); // b is in VLAN 20
    // Move b to VLAN 10 on the other switch: the trunk carries VLAN 10 across.
    net.links = net.links.filter((l) => !l.a.startsWith("b:"));
    net.links.push({ a: "b:eth0", b: "sw2:fa0/1" });
    expect(roundTrip(net, "a", "10.0.10.2").ok).toBe(true);
    // Without the trunk, VLAN 10 frames can't cross.
    dev(net, "sw1")!.ports.find((p) => p.name === "fa0/8")!.trunk = false;
    dev(net, "sw2")!.ports.find((p) => p.name === "fa0/8")!.trunk = false;
    expect(roundTrip(net, "a", "10.0.10.2").ok).toBe(false);
  });
});

describe("routing", () => {
  it("a router joins two networks; both sides need a gateway", () => {
    const net = buildNet(twoLans());
    expect(roundTrip(net, "pc1", "192.168.2.20").ok).toBe(true);
    delete dev(net, "pc2")!.gateway;
    const t = roundTrip(net, "pc1", "192.168.2.20");
    expect(t.ok).toBe(false);
    expect(t.replyFail?.why).toMatch(/reply couldn't get back/);
    expect(sh(net, "pc1")("ping 192.168.2.20")).toContain("Request timed out.");
  });

  it("traceroute lists the router, then the destination", () => {
    const net = buildNet(twoLans());
    const t = trace(net, "pc1", "192.168.2.20");
    expect(t.done).toBe(true);
    expect(t.hops.map((h) => h.ip)).toEqual(["192.168.1.1", "192.168.2.20"]);
    expect(sh(net, "pc1")("tracert 192.168.2.20")).toContain("Trace complete.");
    expect(sh(net, "pc2")("traceroute 192.168.1.10")).toContain(" 1  192.168.2.1");
  });

  it("static routes join a third network; missing routes say net unreachable", () => {
    const spec = twoLans();
    spec.devices.push(
      { id: "r2", kind: "router", x: 0, y: 0, ports: [{ name: "g0/0", ip: "10.0.0.2/30" }, { name: "g0/1", ip: "172.16.0.1/24" }] },
      { id: "srv", kind: "server", x: 0, y: 0, ip: "172.16.0.10/24", gw: "172.16.0.1" },
    );
    (spec.devices.find((d) => d.id === "r1")!.ports as { name: string; ip?: string }[]).push({ name: "g0/2", ip: "10.0.0.1/30" });
    spec.links!.push("r1:g0/2 r2:g0/0", "r2:g0/1 srv");
    const net = buildNet(spec);
    expect(roundTrip(net, "pc1", "172.16.0.10").fail?.code).toBe("no-route");
    expect(sh(net, "pc1")("ping 172.16.0.10")).toContain("Destination net unreachable");
    dev(net, "r1")!.routes = [{ net: "172.16.0.0/24", via: "10.0.0.2" }];
    expect(roundTrip(net, "pc1", "172.16.0.10").ok).toBe(false); // r2 can't route back
    dev(net, "r2")!.routes = [{ net: "0.0.0.0/0", via: "10.0.0.1" }];
    expect(roundTrip(net, "pc1", "172.16.0.10").ok).toBe(true);
    expect(trace(net, "pc1", "172.16.0.10").hops.map((h) => h.ip)).toEqual(["192.168.1.1", "10.0.0.2", "172.16.0.10"]);
  });

  it("detects a routing loop", () => {
    const net = buildNet({
      devices: [
        { id: "pc", kind: "pc", x: 0, y: 0, ip: "10.1.0.10/24", gw: "10.1.0.1" },
        { id: "r1", kind: "router", x: 0, y: 0, ports: [{ name: "g0/0", ip: "10.1.0.1/24" }, { name: "g0/1", ip: "10.9.0.1/30" }], routes: [{ net: "0.0.0.0/0", via: "10.9.0.2" }] },
        { id: "r2", kind: "router", x: 0, y: 0, ports: [{ name: "g0/0", ip: "10.9.0.2/30" }], routes: [{ net: "0.0.0.0/0", via: "10.9.0.1" }] },
      ],
      links: ["pc r1:g0/0", "r1:g0/1 r2:g0/0"],
    });
    expect(["loop", "ttl"]).toContain(roundTrip(net, "pc", "8.8.8.8").fail?.code);
  });
});

const office = (): NetSpec => ({
  devices: [
    { id: "pc1", kind: "pc", x: 10, y: 50, ip: "dhcp" },
    { id: "sw1", kind: "switch", x: 30, y: 50 },
    { id: "dns1", kind: "server", x: 30, y: 80, ip: "192.168.1.53/24", gw: "192.168.1.1", dns: "8.8.8.8", records: { "intranet.acme.local": "192.168.1.80" } },
    {
      id: "r1", kind: "router", x: 55, y: 50,
      ports: [{ name: "g0/0", ip: "192.168.1.1/24", nat: "inside" }, { name: "g0/1", ip: "203.0.113.2/30", nat: "outside" }],
      routes: [{ net: "0.0.0.0/0", via: "203.0.113.1" }],
      dhcp: { network: "192.168.1.0/24", gateway: "192.168.1.1", dns: "192.168.1.53" },
    },
    {
      id: "inet", kind: "internet", x: 85, y: 50, ports: [{ name: "isp", ip: "203.0.113.1/30" }],
      hosts: { "93.184.216.34": { name: "example.com", ports: [80, 443] }, "8.8.8.8": { name: "dns.google", ports: [53] } },
    },
  ],
  links: ["pc1 sw1", "dns1 sw1", "sw1 r1:g0/0", "r1:g0/1 inet:isp"],
});

describe("services", () => {
  it("DHCP gives an address, gateway and DNS server", () => {
    const net = buildNet(office());
    const r = dhcp(net, "pc1");
    expect(r.ok).toBe(true);
    expect(dev(net, "pc1")!.ports[0]!.ip).toBe("192.168.1.100");
    expect(dev(net, "pc1")!.gateway).toBe("192.168.1.1");
    expect(r.hops.map((h) => h.label)).toEqual(["DISCOVER", "OFFER", "REQUEST", "ACK"]);
  });

  it("without a DHCP server Windows falls back to 169.254.x.x", () => {
    const net = buildNet(office());
    delete dev(net, "r1")!.dhcp;
    expect(sh(net, "pc1")("ipconfig /renew")).toMatch(/Autoconfiguration IPv4 Address.*169\.254\./);
  });

  it("DNS: internal names from the company server, public names via its upstream", () => {
    const net = buildNet(office());
    dhcp(net, "pc1");
    expect(resolve(net, "pc1", "intranet.acme.local").ip).toBe("192.168.1.80");
    expect(resolve(net, "pc1", "example.com").ip).toBe("93.184.216.34");
    expect(resolve(net, "pc1", "nope.example").code).toBe("nxdomain");
    expect(sh(net, "pc1")("nslookup example.com")).toContain("Address:  93.184.216.34");
  });

  it("NAT lets private addresses reach the internet", () => {
    const net = buildNet(office());
    dhcp(net, "pc1");
    expect(roundTrip(net, "pc1", "93.184.216.34").ok).toBe(true);
    expect(connect(net, "pc1", "example.com", 443).state).toBe("open");
    expect(connect(net, "pc1", "example.com", 23).state).toBe("refused");
    dev(net, "r1")!.ports.find((p) => p.name === "g0/1")!.nat = undefined;
    const t = roundTrip(net, "pc1", "93.184.216.34");
    expect(t.ok).toBe(false);
    expect(t.replyFail?.why).toMatch(/NAT/);
  });

  it("curl, nc and telnet report open, refused and timed-out ports", () => {
    const net = buildNet(office());
    dhcp(net, "pc1");
    dev(net, "pc1")!.os = "linux";
    const t = sh(net, "pc1");
    expect(t("curl http://example.com")).toContain("Welcome to example.com");
    expect(t("nc -zv example.com 443")).toContain("succeeded");
    expect(t("nc -zv example.com 25")).toContain("Connection refused");
  });
});

describe("firewall", () => {
  const spec = (): NetSpec => ({
    devices: [
      { id: "pc", kind: "pc", x: 0, y: 0, ip: "10.0.1.10/24", gw: "10.0.1.1" },
      { id: "fw", kind: "firewall", x: 0, y: 0, ports: [{ name: "lan", ip: "10.0.1.1/24" }, { name: "dmz", ip: "10.0.2.1/24" }] },
      { id: "web", kind: "server", x: 0, y: 0, ip: "10.0.2.10/24", gw: "10.0.2.1", services: [80, 443, 22] },
    ],
    links: ["pc fw:lan", "fw:dmz web"],
  });

  it("blocks everything by default, then allows only what the rules say", () => {
    const net = buildNet(spec());
    expect(roundTrip(net, "pc", "10.0.2.10").fail?.code).toBe("blocked");
    expect(connect(net, "pc", "10.0.2.10", 443).state).toBe("timeout");
    dev(net, "fw")!.rules = [{ action: "allow", proto: "tcp", src: "any", dst: "10.0.2.10", port: 443 }];
    expect(connect(net, "pc", "10.0.2.10", 443).state).toBe("open"); // replies pass: the firewall is stateful
    expect(connect(net, "pc", "10.0.2.10", 22).state).toBe("timeout");
    expect(roundTrip(net, "pc", "10.0.2.10").ok).toBe(false); // ping still blocked
  });

  it("is configured from its console", () => {
    const net = buildNet(spec());
    const t = sh(net, "fw");
    t("enable");
    t("conf t");
    expect(t("firewall allow icmp any any")).toContain("Rule 1 added");
    t("end");
    expect(t("show firewall")).toMatch(/ALLOW icmp/);
    expect(roundTrip(net, "pc", "10.0.2.10").ok).toBe(true);
  });
});

describe("terminals", () => {
  it("router console: abbreviations, interface config and routes", () => {
    const spec = twoLans();
    spec.devices[2] = { id: "r1", kind: "router", x: 50, y: 50 };
    const net = buildNet(spec);
    expect(roundTrip(net, "pc1", "192.168.2.20").ok).toBe(false);
    const t = sh(net, "r1");
    expect(t("conf t")).toContain("Invalid input");
    t("en");
    t("conf t");
    t("int g0/0");
    t("ip add 192.168.1.1 255.255.255.0");
    t("no shut");
    t("exit");
    t("interface GigabitEthernet0/1");
    t("ip address 192.168.2.1 255.255.255.0");
    t("end");
    expect(t("sh ip int br")).toMatch(/GigabitEthernet0\/0\s+192\.168\.1\.1/);
    expect(t("show ip route")).toContain("C     192.168.2.0/24 is directly connected, GigabitEthernet0/1");
    expect(roundTrip(net, "pc1", "192.168.2.20").ok).toBe(true);
    expect(t("ping 192.168.2.20")).toContain("!!!!!");
  });

  it("switch console: VLANs and access ports", () => {
    const net = buildNet(lan());
    const t = sh(net, "sw1");
    t("enable");
    t("configure terminal");
    t("vlan 10");
    t("name STAFF");
    t("exit");
    t("interface fa0/2");
    t("switchport mode access");
    t("switchport access vlan 10");
    t("end");
    expect(t("show vlan brief")).toMatch(/10\s+STAFF\s+active\s+Fa0\/2/);
    expect(roundTrip(net, "pc1", "192.168.1.20").ok).toBe(false);
  });

  it("Windows netsh and Linux ip commands change settings", () => {
    const net = buildNet(twoLans());
    delete dev(net, "pc1")!.ports[0]!.ip;
    const w = sh(net, "pc1");
    expect(w('netsh interface ip set address "Ethernet" static 192.168.1.15 255.255.255.0 192.168.1.1')).toBe("Ok.");
    expect(w("ipconfig")).toContain("IPv4 Address. . . . . . . . . . . : 192.168.1.15");
    const l = sh(net, "pc2");
    l("sudo ip route del default");
    expect(roundTrip(net, "pc1", "192.168.2.20").ok).toBe(false);
    l("sudo ip route add default via 192.168.2.1");
    expect(roundTrip(net, "pc1", "192.168.2.20").ok).toBe(true);
    expect(l("ip route")).toContain("default via 192.168.2.1 dev eth0");
  });
});

describe("goals", () => {
  it("checks without changing the network", () => {
    const net = buildNet(twoLans());
    const before = JSON.stringify(net);
    expect(checkGoal(net, { text: "", ping: { from: "pc1", to: "192.168.2.20" } }).met).toBe(true);
    expect(checkGoal(net, { text: "", ip: { dev: "pc1", in: "192.168.1.0/24" } }).met).toBe(true);
    expect(checkGoal(net, { text: "", ping: { from: "pc1", to: "10.9.9.9", ok: false } }).met).toBe(true);
    expect(JSON.stringify(net)).toBe(before);
  });
});
