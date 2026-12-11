// Ready-made networks for the playground: from two PCs to a small company.
import type { NetSpec } from "./build";

const INTERNET_HOSTS = {
  "93.184.216.34": { name: "example.com", ports: [80, 443] },
  "142.250.183.100": { name: "google.com", ports: [80, 443] },
  "8.8.8.8": { name: "dns.google", ports: [53] },
};

export const TEMPLATES: { id: string; title: string; summary: string; spec: NetSpec }[] = [
  {
    id: "two-pcs",
    title: "Two PCs and a switch",
    summary: "The smallest network: ping from one PC to the other.",
    spec: {
      devices: [
        { id: "pc1", kind: "pc", name: "PC1", x: 18, y: 55, ip: "192.168.1.10/24" },
        { id: "sw1", kind: "switch", name: "Switch1", x: 50, y: 30 },
        { id: "pc2", kind: "pc", name: "PC2", os: "linux", x: 82, y: 55, ip: "192.168.1.20/24" },
      ],
      links: ["pc1 sw1", "pc2 sw1"],
    },
  },
  {
    id: "home",
    title: "Home network",
    summary: "A home router gives out addresses (DHCP) and shares one internet connection (NAT).",
    spec: {
      devices: [
        { id: "pc1", kind: "pc", name: "PC", x: 12, y: 30, ip: "dhcp" },
        { id: "lap1", kind: "laptop", name: "Laptop", os: "linux", x: 12, y: 75, ip: "dhcp" },
        { id: "sw1", kind: "switch", name: "Switch", x: 35, y: 52 },
        {
          id: "r1", kind: "router", name: "HomeRouter", x: 60, y: 52,
          ports: [{ name: "g0/0", ip: "192.168.1.1/24", nat: "inside" }, { name: "g0/1", ip: "203.0.113.2/30", nat: "outside" }],
          routes: [{ net: "0.0.0.0/0", via: "203.0.113.1" }],
          dhcp: { network: "192.168.1.0/24", gateway: "192.168.1.1", dns: "8.8.8.8" },
        },
        { id: "inet", kind: "internet", name: "Internet", x: 87, y: 52, ports: [{ name: "isp", ip: "203.0.113.1/30" }], hosts: INTERNET_HOSTS },
      ],
      links: ["pc1 sw1", "lap1 sw1", "sw1 r1:g0/0", "r1:g0/1 inet:isp"],
    },
  },
  {
    id: "two-networks",
    title: "Two networks and a router",
    summary: "A router joins two networks. Each PC needs a gateway.",
    spec: {
      devices: [
        { id: "pc1", kind: "pc", name: "PC1", x: 10, y: 50, ip: "192.168.1.10/24", gw: "192.168.1.1" },
        { id: "sw1", kind: "switch", name: "Switch1", x: 30, y: 50 },
        { id: "r1", kind: "router", name: "R1", x: 50, y: 50, ports: [{ name: "g0/0", ip: "192.168.1.1/24" }, { name: "g0/1", ip: "192.168.2.1/24" }] },
        { id: "sw2", kind: "switch", name: "Switch2", x: 70, y: 50 },
        { id: "pc2", kind: "pc", name: "PC2", os: "linux", x: 90, y: 50, ip: "192.168.2.20/24", gw: "192.168.2.1" },
      ],
      links: ["pc1 sw1", "sw1 r1:g0/0", "r1:g0/1 sw2", "sw2 pc2"],
    },
  },
  {
    id: "office",
    title: "Small office",
    summary: "Staff PCs, a file server and a DNS server behind one router.",
    spec: {
      devices: [
        { id: "pc1", kind: "pc", name: "Reception", x: 10, y: 22, ip: "dhcp" },
        { id: "pc2", kind: "pc", name: "Accounts", x: 10, y: 52, ip: "dhcp" },
        { id: "lap1", kind: "laptop", name: "Manager", os: "linux", x: 10, y: 82, ip: "dhcp" },
        { id: "sw1", kind: "switch", name: "OfficeSwitch", x: 36, y: 52 },
        { id: "files", kind: "server", name: "FileServer", x: 36, y: 86, ip: "192.168.10.20/24", gw: "192.168.10.1", services: [22, 445] },
        { id: "dns1", kind: "server", name: "DNS", x: 36, y: 18, ip: "192.168.10.53/24", gw: "192.168.10.1", dns: "8.8.8.8", services: [53], records: { "files.office.lan": "192.168.10.20" } },
        {
          id: "r1", kind: "router", name: "OfficeRouter", x: 63, y: 52,
          ports: [{ name: "g0/0", ip: "192.168.10.1/24", nat: "inside" }, { name: "g0/1", ip: "203.0.113.6/30", nat: "outside" }],
          routes: [{ net: "0.0.0.0/0", via: "203.0.113.5" }],
          dhcp: { network: "192.168.10.0/24", gateway: "192.168.10.1", dns: "192.168.10.53" },
        },
        { id: "inet", kind: "internet", name: "Internet", x: 88, y: 52, ports: [{ name: "isp", ip: "203.0.113.5/30" }], hosts: INTERNET_HOSTS },
      ],
      links: ["pc1 sw1", "pc2 sw1", "lap1 sw1", "files sw1", "dns1 sw1", "sw1 r1:g0/0", "r1:g0/1 inet:isp"],
    },
  },
  {
    id: "vlans",
    title: "Two departments with VLANs",
    summary: "One switch per floor, VLAN 10 for staff and VLAN 20 for guests, joined by a trunk.",
    spec: {
      devices: [
        { id: "s1", kind: "pc", name: "Staff1", x: 10, y: 25, ip: "10.10.10.11/24", gw: "10.10.10.1" },
        { id: "g1", kind: "laptop", name: "Guest1", x: 10, y: 75, ip: "10.10.20.11/24", gw: "10.10.20.1" },
        { id: "sw1", kind: "switch", name: "Floor1", x: 33, y: 50, vlans: { "fa0/1": 10, "fa0/2": 20 }, trunks: ["fa0/8"] },
        { id: "sw2", kind: "switch", name: "Floor2", x: 62, y: 50, vlans: { "fa0/1": 10, "fa0/2": 20, "fa0/3": 10, "fa0/4": 20 }, trunks: ["fa0/8"] },
        { id: "s2", kind: "pc", name: "Staff2", os: "linux", x: 90, y: 25, ip: "10.10.10.12/24", gw: "10.10.10.1" },
        { id: "g2", kind: "laptop", name: "Guest2", x: 90, y: 75, ip: "10.10.20.12/24", gw: "10.10.20.1" },
        { id: "r1", kind: "router", name: "CoreRouter", x: 47, y: 88, ports: [{ name: "g0/0", ip: "10.10.10.1/24" }, { name: "g0/1", ip: "10.10.20.1/24" }] },
      ],
      links: ["s1 sw1:fa0/1", "g1 sw1:fa0/2", "sw1:fa0/8 sw2:fa0/8", "s2 sw2:fa0/1", "g2 sw2:fa0/2", "r1:g0/0 sw2:fa0/3", "r1:g0/1 sw2:fa0/4"],
    },
  },
  {
    id: "company",
    title: "Company with a DMZ",
    summary: "Staff network, a public web server in the DMZ, and a firewall in front of everything.",
    spec: {
      devices: [
        { id: "pc1", kind: "pc", name: "Staff1", x: 8, y: 30, ip: "10.0.1.11/24", gw: "10.0.1.1", dns: "8.8.8.8" },
        { id: "pc2", kind: "pc", name: "Staff2", os: "linux", x: 8, y: 72, ip: "10.0.1.12/24", gw: "10.0.1.1", dns: "8.8.8.8" },
        { id: "sw1", kind: "switch", name: "StaffSwitch", x: 28, y: 50 },
        {
          id: "fw", kind: "firewall", name: "Firewall", x: 52, y: 50,
          ports: [{ name: "lan", ip: "10.0.1.1/24" }, { name: "dmz", ip: "10.0.2.1/24" }, { name: "wan", ip: "198.51.100.2/30" }],
          routes: [{ net: "0.0.0.0/0", via: "198.51.100.1" }],
          rules: [
            { action: "allow", proto: "any", src: "10.0.1.0/24", dst: "any" },
            { action: "allow", proto: "tcp", src: "any", dst: "10.0.2.10", port: 443 },
          ],
          policy: "deny",
        },
        { id: "web", kind: "server", name: "WebServer", x: 52, y: 88, ip: "10.0.2.10/24", gw: "10.0.2.1", services: [80, 443, 22] },
        {
          id: "edge", kind: "router", name: "EdgeRouter", x: 72, y: 50,
          ports: [{ name: "g0/0", ip: "198.51.100.1/30", nat: "inside" }, { name: "g0/1", ip: "203.0.113.10/30", nat: "outside" }],
          routes: [{ net: "0.0.0.0/0", via: "203.0.113.9" }, { net: "10.0.0.0/16", via: "198.51.100.2" }],
        },
        { id: "inet", kind: "internet", name: "Internet", x: 92, y: 50, ports: [{ name: "isp", ip: "203.0.113.9/30" }], hosts: INTERNET_HOSTS },
      ],
      links: ["pc1 sw1", "pc2 sw1", "sw1 fw:lan", "fw:dmz web", "fw:wan edge:g0/0", "edge:g0/1 inet:isp"],
    },
  },
];
