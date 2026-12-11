// Simulated terminals. Each command is answered from the simulated network, in the format the
// real tool prints. Three shells:
//   windows - Command Prompt: ipconfig, ping, tracert, nslookup, arp -a, netsh, telnet, curl
//   linux   - bash: ip a, ip route, ping, traceroute, dig, nslookup, curl, nc, dhclient
//   cli     - a router/switch console (industry-standard syntax): enable, configure terminal,
//             interface, ip address, ip route, vlan, switchport, ip dhcp pool, show ...
// Commands that change settings mutate the network passed in; the caller re-renders.
import { splitAddr } from "./build";
import {
  type Device,
  type Net,
  type Port,
  inCidr,
  intToIp,
  ipToInt,
  isHost,
  isIp,
  maskToPrefix,
  networkOf,
  parseCidr,
  peer,
  portUp,
  prefixToMask,
} from "./model";
import { type Hop, connect, dhcp, filter, originIp, resolve, roundTrip, trace } from "./sim";

export type Mode = "user" | "enable" | "config" | "if" | "dhcp" | "vlan";
export type Shell = { kind: "windows" | "linux" | "cli"; mode: Mode; iface?: string; pool?: string; vlan?: number };
export type Out = { lines: string[]; hops: Hop[]; changed: boolean; clear?: boolean };

export function newShell(d: Device): Shell {
  if (isHost(d)) return { kind: d.os === "linux" ? "linux" : "windows", mode: "user" };
  return { kind: "cli", mode: "user" };
}

export function prompt(d: Device, sh: Shell): string {
  if (sh.kind === "windows") return "C:\\Users\\student>";
  if (sh.kind === "linux") return `student@${d.name.toLowerCase()}:~$`;
  const tail = { user: ">", enable: "#", config: "(config)#", if: "(config-if)#", dhcp: "(dhcp-config)#", vlan: "(config-vlan)#" }[sh.mode];
  return `${d.name}${tail}`;
}

const rtt = (routers: number, internet: boolean) => 1 + routers * 2 + (internet ? 11 : 0);
const out = (lines: string[] = [], hops: Hop[] = [], changed = false): Out => ({ lines, hops, changed });

/** Long interface names as consoles print them. */
export function longPort(n: string): string {
  if (/^g\d/.test(n)) return "GigabitEthernet" + n.slice(1);
  if (/^fa\d/.test(n)) return "FastEthernet" + n.slice(2);
  return n;
}
const shortPort = (n: string) => (/^fa\d/.test(n) ? "Fa" + n.slice(2) : /^g\d/.test(n) ? "Gi" + n.slice(1) : n);

/** "gig0/1", "GigabitEthernet0/1", "g0/1", "f0/2", "fa0/2", "lan" -> the device's port name. */
export function findPort(d: Device, token: string): Port | undefined {
  const t = token.toLowerCase();
  const exact = d.ports.find((p) => p.name.toLowerCase() === t);
  if (exact) return exact;
  const m = /^([a-z]+)\s*([\d/]+)$/.exec(t);
  if (!m) return undefined;
  const [, letters, num] = m;
  if ("gigabitethernet".startsWith(letters!)) return d.ports.find((p) => p.name === "g" + num);
  if ("fastethernet".startsWith(letters!)) return d.ports.find((p) => p.name === "fa" + num);
  if ("ethernet".startsWith(letters!)) return d.ports.find((p) => p.name === "eth" + num);
  return undefined;
}

const firstPort = (d: Device) => d.ports[0];

function resolveTarget(net: Net, d: Device, target: string): { ip?: string; lines: string[]; hops: Hop[]; name?: string } {
  if (isIp(target)) return { ip: target, lines: [], hops: [] };
  const r = resolve(net, d.id, target);
  if (!r.ok) return { lines: [], hops: r.hops };
  return { ip: r.ip, lines: [], hops: r.hops, name: target };
}

// ---------------------------------------------------------------- shared: ping

function pingLines(net: Net, d: Device, target: string, count: number, style: "windows" | "linux" | "cli"): Out {
  const r = resolveTarget(net, d, target);
  if (!r.ip) {
    if (style === "windows") return out([`Ping request could not find host ${target}. Please check the name and try again.`], r.hops);
    if (style === "linux") return out([`ping: ${target}: Name or service not known`], r.hops);
    return out([`% Unrecognized host or address, or protocol not running.`], r.hops);
  }
  const ip = r.ip;
  const trip = roundTrip(net, d.id, ip);
  const internet = trip.routers.some((x) => net.devices.find((y) => y.id === x.dev)?.kind === "internet") || isIpPublicHost(net, ip);
  const t = rtt(trip.routers.length, internet);
  const src = originIp(d, ip);
  const f = trip.fail;
  if (style === "windows") {
    const head = [`Pinging ${r.name ? `${r.name} [${ip}]` : ip} with 32 bytes of data:`];
    if (f && (f.code === "no-ip" || f.code === "no-gateway" || f.code === "gw-subnet")) {
      return out(["PING: transmit failed. General failure.", "", `(${f.why})`], trip.hops);
    }
    let line: string;
    let ok = 0;
    if (trip.ok) {
      line = `Reply from ${ip}: bytes=32 time${t < 1 ? "<1" : "="}${t}ms TTL=${trip.ttlBack}`;
      ok = count;
    } else if (f?.code === "arp" && f.at === d.id) line = `Reply from ${src}: Destination host unreachable.`;
    else if (f?.code === "no-route") line = `Reply from ${netIpOf(net, f.at, d)}: Destination net unreachable.`;
    else line = "Request timed out.";
    const lines = [...head, ...Array.from({ length: count }, () => line), "", `Ping statistics for ${ip}:`];
    const received = trip.ok ? count : line.startsWith("Reply") ? count : 0;
    lines.push(`    Packets: Sent = ${count}, Received = ${received}, Lost = ${count - received} (${Math.round(((count - received) / count) * 100)}% loss),`);
    if (ok) lines.push("Approximate round trip times in milli-seconds:", `    Minimum = ${t}ms, Maximum = ${t + 1}ms, Average = ${t}ms`);
    if (!trip.ok) lines.push("", `(${(f ?? trip.replyFail)!.why})`);
    return out(lines, trip.hops);
  }
  if (style === "linux") {
    if (f && (f.code === "no-gateway" || f.code === "gw-subnet" || f.code === "no-ip")) {
      return out(["ping: connect: Network is unreachable", "", `(${f.why})`], trip.hops);
    }
    const lines = [`PING ${r.name ?? ip} (${ip}) 56(84) bytes of data.`];
    for (let i = 1; i <= count; i++) {
      if (trip.ok) lines.push(`64 bytes from ${r.name ? `${r.name} (${ip})` : ip}: icmp_seq=${i} ttl=${trip.ttlBack} time=${t}.${(i * 7) % 10} ms`);
      else if (f?.code === "arp" && f.at === d.id) lines.push(`From ${src} icmp_seq=${i} Destination Host Unreachable`);
      else if (f?.code === "no-route") lines.push(`From ${netIpOf(net, f.at, d)} icmp_seq=${i} Destination Net Unreachable`);
    }
    const rec = trip.ok ? count : 0;
    lines.push("", `--- ${r.name ?? ip} ping statistics ---`, `${count} packets transmitted, ${rec} received, ${Math.round(((count - rec) / count) * 100)}% packet loss, time ${(count - 1) * 1001}ms`);
    if (trip.ok) lines.push(`rtt min/avg/max/mdev = ${t}.0/${t}.3/${t}.9/0.2 ms`);
    else lines.push("", `(${(f ?? trip.replyFail)!.why})`);
    return out(lines, trip.hops);
  }
  const marks = trip.ok ? "!".repeat(count) : f?.code === "no-route" ? "U".repeat(count) : ".".repeat(count);
  const lines = ["Type escape sequence to abort.", `Sending ${count}, 100-byte ICMP Echos to ${ip}, timeout is 2 seconds:`, marks];
  lines.push(trip.ok ? `Success rate is 100 percent (${count}/${count}), round-trip min/avg/max = ${t}/${t}/${t + 1} ms` : `Success rate is 0 percent (0/${count})`);
  if (!trip.ok) lines.push(`(${(f ?? trip.replyFail)!.why})`);
  return out(lines, trip.hops);
}

function isIpPublicHost(net: Net, ip: string) {
  return net.devices.some((d) => d.kind === "internet" && d.hosts?.[ip]);
}

/** The address a router replies from: its interface facing the sender. */
function netIpOf(net: Net, devId: string, sender: Device): string {
  const d = net.devices.find((x) => x.id === devId);
  const src = sender.ports.find((p) => p.ip)?.ip ?? "0.0.0.0";
  return d ? originIp(d, src) : devId;
}

function traceLines(net: Net, d: Device, target: string, style: "windows" | "linux" | "cli"): Out {
  const r = resolveTarget(net, d, target);
  if (!r.ip) return out([style === "linux" ? `${target}: Name or service not known` : `Unable to resolve target system name ${target}.`], r.hops);
  const t = trace(net, d.id, r.ip);
  const lines: string[] = [];
  if (style === "windows") lines.push(`Tracing route to ${r.name ? `${r.name} [${r.ip}]` : r.ip}`, "over a maximum of 30 hops:", "");
  else if (style === "linux") lines.push(`traceroute to ${r.name ?? r.ip} (${r.ip}), 30 hops max, 60 byte packets`);
  else lines.push("Type escape sequence to abort.", `Tracing the route to ${r.ip}`, "");
  t.hops.forEach((h, i) => {
    const n = String(i + 1).padStart(2);
    const ms = 1 + i * 2;
    if (style === "windows") lines.push(h.ip ? `${n}    ${ms} ms    ${ms} ms    ${ms + 1} ms  ${h.ip}` : `${n}     *        *        *     Request timed out.`);
    else if (style === "linux") lines.push(h.ip ? `${n}  ${h.ip} (${h.ip})  ${ms}.1 ms  ${ms}.3 ms  ${ms}.2 ms` : `${n}  * * *`);
    else lines.push(h.ip ? `  ${i + 1} ${h.ip} ${ms} msec ${ms} msec ${ms + 1} msec` : `  ${i + 1}  *  *  *`);
  });
  if (style === "windows") lines.push("", t.done ? "Trace complete." : `(${t.fail?.why ?? "No reply."})`);
  else if (!t.done) lines.push("", `(${t.fail?.why ?? "No reply."})`);
  return out(lines, t.anim);
}

function nslookupLines(net: Net, d: Device, q: string, style: "windows" | "linux"): Out {
  if (!q) return out(["Usage: nslookup <name>"]);
  const r = resolve(net, d.id, q);
  const srvLabel = r.serverName ?? "Unknown";
  if (r.code === "no-dns") return out([style === "windows" ? "*** Default servers are not available" : ";; connection timed out; no servers could be reached", "", `(${r.why})`]);
  if (r.code === "timeout") {
    return out(
      style === "windows"
        ? [`DNS request timed out.`, `    timeout was 2 seconds.`, `Server:  UnKnown`, `Address:  ${r.server}`, "", `(${r.why})`]
        : [";; connection timed out; no servers could be reached", "", `(${r.why})`],
      r.hops,
    );
  }
  const head = style === "windows" ? [`Server:  ${srvLabel}`, `Address:  ${r.server}`, ""] : [`Server:\t\t${r.server}`, `Address:\t${r.server}#53`, ""];
  if (!r.ok) {
    return out([...head, style === "windows" ? `*** ${srvLabel} can't find ${q}: Non-existent domain` : `** server can't find ${q}: NXDOMAIN`], r.hops);
  }
  return out(
    style === "windows"
      ? [...head, "Non-authoritative answer:", `Name:    ${q}`, `Address:  ${r.ip}`]
      : [...head, "Non-authoritative answer:", `Name:\t${q}`, `Address: ${r.ip}`],
    r.hops,
  );
}

function parseUrl(u: string): { host: string; port: number } | null {
  const m = /^(?:(https?):\/\/)?([^/:\s]+)(?::(\d+))?/.exec(u);
  if (!m) return null;
  return { host: m[2]!, port: m[3] ? Number(m[3]) : m[1] === "https" ? 443 : 80 };
}

function curlLines(net: Net, d: Device, url: string, headOnly: boolean): Out {
  const u = parseUrl(url);
  if (!u) return out(["curl: (3) URL using bad/illegal format or missing URL"]);
  const c = connect(net, d.id, u.host, u.port);
  if (c.state === "no-dns") return out([`curl: (6) Could not resolve host: ${u.host}`, "", `(${c.why})`], c.hops);
  if (c.state === "refused") return out([`curl: (7) Failed to connect to ${u.host} port ${u.port}: Connection refused`, "", `(${c.why})`], c.hops);
  if (!c.ok) return out([`curl: (28) Failed to connect to ${u.host} port ${u.port}: Timed out`, "", `(${c.why})`], c.hops);
  const site = net.devices.find((x) => x.kind === "internet" && x.hosts?.[c.ip!])?.hosts?.[c.ip!]?.name ?? u.host;
  if (headOnly) return out(["HTTP/1.1 200 OK", "Content-Type: text/html", `Server: ${site}`], c.hops);
  return out([`<html><head><title>${site}</title></head>`, `<body><h1>Welcome to ${site}</h1></body></html>`], c.hops);
}

function telnetLines(net: Net, d: Device, host: string, port: number, style: "windows" | "linux"): Out {
  const c = connect(net, d.id, host, port);
  if (c.ok) return out(style === "windows" ? [`Connecting To ${host}...`, `Connected to ${host} on port ${port}. (Press Enter to close.)`] : [`Trying ${c.ip}...`, `Connected to ${host}.`, "Escape character is '^]'."], c.hops);
  if (style === "windows") return out([`Connecting To ${host}...Could not open connection to the host, on port ${port}: Connect failed`, "", `(${c.why})`], c.hops);
  if (c.state === "refused") return out([`Trying ${c.ip}...`, `telnet: Unable to connect to remote host: Connection refused`, "", `(${c.why})`], c.hops);
  return out([`Trying ${c.ip ?? host}...`, `telnet: Unable to connect to remote host: Connection timed out`, "", `(${c.why})`], c.hops);
}

// ---------------------------------------------------------------- Windows

function windows(net: Net, d: Device, line: string): Out {
  const args = splitArgs(line);
  const cmd = (args[0] ?? "").toLowerCase();
  const p = firstPort(d)!;
  switch (cmd) {
    case "":
      return out();
    case "cls":
      return { ...out(), clear: true };
    case "help":
      return out([
        "Commands you can use:",
        "  ipconfig [/all | /renew | /release]   your IP settings",
        "  ping <ip|name> [-n count]            is it reachable?",
        "  tracert <ip|name>                    the routers on the way",
        "  nslookup <name>                      ask DNS for an address",
        "  arp -a                               addresses learned on this network",
        "  route print                          this PC's routes",
        '  netsh interface ip set address "Ethernet" static <ip> <mask> [gateway]',
        '  netsh interface ip set address "Ethernet" dhcp',
        '  netsh interface ip set dns "Ethernet" static <ip>',
        "  telnet <host> <port>                 is a TCP port open?",
        "  curl http://<host>                   fetch a web page",
        "  hostname, getmac, cls",
      ]);
    case "hostname":
      return out([d.name]);
    case "getmac":
      return out(["Physical Address    Transport Name", "=================== ==========================================================", `${p.mac.replace(/:/g, "-").toUpperCase()}   \\Device\\Tcpip_{${d.id.toUpperCase()}}`]);
    case "ipconfig": {
      const flag = (args[1] ?? "").toLowerCase();
      if (flag === "/renew") {
        const r = dhcp(net, d.id);
        return out(["", "Windows IP Configuration", "", ...ipconfigBlock(d, false), ...(r.ok ? [] : ["", `(${r.why} Windows picked an automatic 169.254.x.x address, which only works with other machines doing the same.)`])], r.hops, true);
      }
      if (flag === "/release") {
        delete p.ip;
        delete p.prefix;
        delete d.gateway;
        return out(["", "Windows IP Configuration", "", ...ipconfigBlock(d, false)], [], true);
      }
      return out(["", "Windows IP Configuration", "", ...ipconfigBlock(d, flag === "/all")]);
    }
    case "ping": {
      const n = args.indexOf("-n");
      const count = n > 0 ? Math.min(10, Math.max(1, Number(args[n + 1]) || 4)) : 4;
      const target = args.slice(1).find((a, i) => !a.startsWith("-") && (n < 0 || i + 1 !== n + 1));
      if (!target) return out(["Usage: ping <ip or name> [-n count]"]);
      return pingLines(net, d, target, count, "windows");
    }
    case "tracert":
      if (!args[1]) return out(["Usage: tracert <ip or name>"]);
      return traceLines(net, d, args[1], "windows");
    case "nslookup":
      return nslookupLines(net, d, args[1] ?? "", "windows");
    case "arp":
      if ((args[1] ?? "").toLowerCase() !== "-a") return out(["Usage: arp -a"]);
      return out(arpWindows(d));
    case "route":
      if ((args[1] ?? "").toLowerCase() !== "print") return out(["Usage: route print"]);
      return out(routePrint(d));
    case "netsh":
      return netsh(d, args.slice(1));
    case "telnet":
      if (!args[1] || !args[2]) return out(["Usage: telnet <host> <port>"]);
      return telnetLines(net, d, args[1], Number(args[2]), "windows");
    case "curl":
      if (!args.find((a) => !a.startsWith("-") && a !== "curl")) return out(["curl: try 'curl http://example.com'"]);
      return curlLines(net, d, args.slice(1).find((a) => !a.startsWith("-"))!, args.includes("-I"));
    default:
      return out([`'${args[0]}' is not recognized as an internal or external command,`, "operable program or batch file. (Type help to see what works here.)"]);
  }
}

function ipconfigBlock(d: Device, all: boolean): string[] {
  const p = firstPort(d)!;
  const connected = !!p && portUp(p);
  if (!connected) return ["Ethernet adapter Ethernet:", "", "   Media State . . . . . . . . . . . : Media disconnected"];
  const lines = ["Ethernet adapter Ethernet:", ""];
  if (all) {
    lines.push(`   Physical Address. . . . . . . . . : ${p.mac.replace(/:/g, "-").toUpperCase()}`, `   DHCP Enabled. . . . . . . . . . . : ${p.dhcp ? "Yes" : "No"}`);
  }
  if (p.ip && p.prefix !== undefined) {
    const auto = p.ip.startsWith("169.254.");
    lines.push(`   ${auto ? "Autoconfiguration IPv4 Address" : "IPv4 Address"}. . . . . . . . . . . : ${p.ip}`.replace("Autoconfiguration IPv4 Address. . . . . . . . . . .", "Autoconfiguration IPv4 Address. ."));
    lines.push(`   Subnet Mask . . . . . . . . . . . : ${prefixToMask(p.prefix)}`);
  }
  lines.push(`   Default Gateway . . . . . . . . . : ${d.gateway ?? ""}`);
  if (all) lines.push(`   DNS Servers . . . . . . . . . . . : ${d.dns ?? ""}`);
  return lines;
}

function arpWindows(d: Device): string[] {
  const p = firstPort(d)!;
  const entries = Object.entries(d.arp ?? {});
  if (!p?.ip || !entries.length) return ["No ARP Entries Found."];
  return [
    "",
    `Interface: ${p.ip} --- 0x4`,
    "  Internet Address      Physical Address      Type",
    ...entries.map(([ip, m]) => `  ${ip.padEnd(22)}${m.replace(/:/g, "-").padEnd(22)}dynamic`),
  ];
}

function routePrint(d: Device): string[] {
  const p = firstPort(d)!;
  const rows: string[] = [];
  if (d.gateway && p?.ip) rows.push(`          0.0.0.0          0.0.0.0   ${d.gateway.padEnd(15)}  ${p.ip.padEnd(15)}     25`);
  if (p?.ip && p.prefix !== undefined) {
    const [n] = networkOf(p.ip, p.prefix).split("/");
    rows.push(`  ${n!.padStart(15)}  ${prefixToMask(p.prefix).padStart(15)}         On-link   ${p.ip.padEnd(15)}    281`);
  }
  return ["IPv4 Route Table", "===========================================================================", "Active Routes:", "Network Destination        Netmask          Gateway       Interface  Metric", ...rows, "==========================================================================="];
}

function netsh(d: Device, a: string[]): Out {
  const low = a.map((x) => x.toLowerCase());
  const p = firstPort(d)!;
  const isSet = low[0] === "interface" && (low[1] === "ip" || low[1] === "ipv4") && low[2] === "set";
  if (isSet && low[3] === "address") {
    if (low[5] === "dhcp") {
      p.dhcp = true;
      return out(["Ok. (Now run ipconfig /renew to ask the DHCP server for an address.)"], [], true);
    }
    const i = low.indexOf("static");
    const [ip, mask, gw] = [a[i + 1], a[i + 2], a[i + 3]];
    const prefix = mask ? maskToPrefix(mask) : null;
    if (i < 0 || !ip || !isIp(ip) || prefix === null) return out(["The syntax supplied for this command is not valid.", 'Example: netsh interface ip set address "Ethernet" static 192.168.1.10 255.255.255.0 192.168.1.1']);
    if (gw && !isIp(gw)) return out(["The gateway isn't a valid address."]);
    p.ip = ip;
    p.prefix = prefix;
    p.dhcp = false;
    if (gw) d.gateway = gw;
    else delete d.gateway;
    return out(["Ok."], [], true);
  }
  if (isSet && low[3] === "dns") {
    if (low[5] === "dhcp") return out(["Ok."], [], true);
    const i = low.indexOf("static");
    const ip = a[i + 1];
    if (i < 0 || !ip || !isIp(ip)) return out(["The syntax supplied for this command is not valid.", 'Example: netsh interface ip set dns "Ethernet" static 192.168.1.53']);
    d.dns = ip;
    return out(["Ok."], [], true);
  }
  return out(["The following command was not found: netsh " + a.join(" "), 'Try: netsh interface ip set address "Ethernet" static <ip> <mask> <gateway>']);
}

// ---------------------------------------------------------------- Linux

/** Services you can start with systemctl, and the TCP ports they listen on. */
const SERVICES: Record<string, number[]> = {
  nginx: [80, 443], apache2: [80, 443], httpd: [80, 443], ssh: [22], sshd: [22], telnet: [23], "telnetd": [23], bind9: [53], named: [53], mysql: [3306], postgresql: [5432],
};

function linux(net: Net, d: Device, line0: string): Out {
  let line = line0.trim();
  if (line.startsWith("sudo ")) line = line.slice(5);
  const args = splitArgs(line);
  const cmd = args[0] ?? "";
  const p = firstPort(d)!;
  const ifn = p?.name ?? "eth0";
  switch (cmd) {
    case "":
      return out();
    case "clear":
      return { ...out(), clear: true };
    case "help":
      return out([
        "Commands you can use:",
        "  ip a | ip addr                      addresses",
        "  ip route                            routes",
        "  ip neigh                            addresses learned on this network (ARP)",
        `  sudo ip addr add <ip>/<prefix> dev ${ifn}`,
        `  sudo ip addr flush dev ${ifn}`,
        "  sudo ip route add default via <ip>",
        `  sudo ip link set ${ifn} up|down`,
        `  sudo dhclient ${ifn}                   ask DHCP for an address`,
        "  ping [-c count] <ip|name>, traceroute <ip|name>",
        "  nslookup <name>, dig <name>, host <name>",
        "  cat /etc/resolv.conf, echo 'nameserver <ip>' | sudo tee /etc/resolv.conf",
        "  curl http://<host>, nc -zv <host> <port>, telnet <host> <port>",
        "  sudo systemctl start|stop|status nginx|ssh|telnet|bind9   run a service",
        "  ss -tln                             ports this machine listens on",
      ]);
    case "hostname":
      return out([d.name.toLowerCase()]);
    case "ifconfig":
      return out(ipA(d).slice(3));
    case "ip": {
      const sub = args[1] ?? "";
      const rest = args.slice(2);
      if (sub === "a" || sub.startsWith("addr") || sub === "address") {
        if (rest[0] === "add") {
          const a = splitAddr(rest[1] ?? "");
          if (!a || !isIp(a[0])) return out(["Error: any valid prefix is expected rather than \"" + (rest[1] ?? "") + "\"."]);
          p.ip = a[0];
          p.prefix = a[1];
          p.dhcp = false;
          return out([], [], true);
        }
        if (rest[0] === "del" || rest[0] === "flush") {
          delete p.ip;
          delete p.prefix;
          return out([], [], true);
        }
        return out(ipA(d));
      }
      if (sub === "r" || sub.startsWith("ro")) {
        if (rest[0] === "add" && rest[1] === "default" && rest[2] === "via" && rest[3]) {
          if (!isIp(rest[3])) return out([`Error: inet address is expected rather than "${rest[3]}".`]);
          if (p.ip && p.prefix !== undefined && !inCidr(rest[3], networkOf(p.ip, p.prefix))) return out(["Error: Nexthop has invalid gateway."]);
          d.gateway = rest[3];
          return out([], [], true);
        }
        if ((rest[0] === "del" || rest[0] === "delete") && rest[1] === "default") {
          delete d.gateway;
          return out([], [], true);
        }
        const lines: string[] = [];
        if (d.gateway) lines.push(`default via ${d.gateway} dev ${ifn}`);
        if (p.ip && p.prefix !== undefined) lines.push(`${networkOf(p.ip, p.prefix)} dev ${ifn} proto kernel scope link src ${p.ip}`);
        return out(lines);
      }
      if (sub === "n" || sub.startsWith("nei")) {
        const e = Object.entries(d.arp ?? {});
        return out(e.map(([ip, m]) => `${ip} dev ${ifn} lladdr ${m} REACHABLE`));
      }
      if (sub === "link" || sub === "l") {
        if (rest[0] === "set" && (rest[2] === "up" || rest[2] === "down")) {
          p.up = rest[2] === "up";
          return out([], [], true);
        }
        return out([`2: ${ifn}: <BROADCAST,MULTICAST${portUp(p) ? ",UP" : ""}> mtu 1500 state ${portUp(p) ? "UP" : "DOWN"}`, `    link/ether ${p.mac} brd ff:ff:ff:ff:ff:ff`]);
      }
      return out([`Object "${sub}" is unknown, try "ip help".`]);
    }
    case "dhclient": {
      const r = dhcp(net, d.id);
      return out(r.ok ? [] : ["No DHCPOFFERS received.", "", `(${r.why})`], r.hops, true);
    }
    case "ping": {
      const c = args.indexOf("-c");
      const count = c > 0 ? Math.min(10, Math.max(1, Number(args[c + 1]) || 4)) : 4;
      const target = args.slice(1).find((a, i) => !a.startsWith("-") && (c < 0 || i + 1 !== c + 1));
      if (!target) return out(["ping: usage error: Destination address required"]);
      return pingLines(net, d, target, count, "linux");
    }
    case "traceroute":
    case "tracepath":
      if (!args[1]) return out(["Usage: traceroute <host>"]);
      return traceLines(net, d, args[1], "linux");
    case "nslookup":
      return nslookupLines(net, d, args[1] ?? "", "linux");
    case "host": {
      const r = resolve(net, d.id, args[1] ?? "");
      return out(r.ok ? [`${args[1]} has address ${r.ip}`] : [`Host ${args[1]} not found: ${r.code === "nxdomain" ? "3(NXDOMAIN)" : "connection timed out"}`, "", `(${r.why})`], r.hops);
    }
    case "dig": {
      const q = args.find((a, i) => i > 0 && !a.startsWith("+") && !a.startsWith("@"));
      if (!q) return out(["Usage: dig <name>"]);
      const r = resolve(net, d.id, q);
      if (args.includes("+short") && (r.ok || r.code === "nxdomain")) return out(r.ok ? [r.ip!] : [], r.hops);
      if (!r.ok && r.code !== "nxdomain") return out([";; connection timed out; no servers could be reached", "", `(${r.why})`], r.hops);
      return out(
        [
          `; <<>> DiG 9.18 <<>> ${q}`,
          `;; ->>HEADER<<- opcode: QUERY, status: ${r.ok ? "NOERROR" : "NXDOMAIN"}`,
          "",
          ";; QUESTION SECTION:",
          `;${q}.\t\t\tIN\tA`,
          ...(r.ok ? ["", ";; ANSWER SECTION:", `${q}.\t\t300\tIN\tA\t${r.ip}`] : []),
          "",
          `;; SERVER: ${r.server}#53(${r.server})`,
        ],
        r.hops,
      );
    }
    case "cat":
      if (args[1] === "/etc/resolv.conf") return out(d.dns ? [`nameserver ${d.dns}`] : ["# no nameserver set"]);
      return out([`cat: ${args[1] ?? ""}: No such file or directory`]);
    case "echo": {
      const m = /nameserver\s+([\d.]+)/.exec(line);
      if (m && /resolv\.conf/.test(line)) {
        d.dns = m[1];
        return out([`nameserver ${m[1]}`], [], true);
      }
      return out([args.slice(1).join(" ").replace(/^['"]|['"]$/g, "")]);
    }
    case "curl": {
      const url = args.slice(1).find((a) => !a.startsWith("-"));
      if (!url) return out(["curl: try 'curl http://example.com'"]);
      return curlLines(net, d, url, args.includes("-I"));
    }
    case "nc": {
      const rest = args.slice(1).filter((a) => !a.startsWith("-"));
      if (rest.length < 2) return out(["usage: nc -zv <host> <port>"]);
      const c = connect(net, d.id, rest[0]!, Number(rest[1]));
      if (c.ok) return out([`Connection to ${rest[0]} ${rest[1]} port [tcp] succeeded!`], c.hops);
      return out([`nc: connect to ${rest[0]} port ${rest[1]} (tcp) ${c.state === "refused" ? "failed: Connection refused" : c.state === "no-dns" ? "failed: Name or service not known" : "timed out"}`, "", `(${c.why})`], c.hops);
    }
    case "telnet":
      if (!args[1] || !args[2]) return out(["Usage: telnet <host> <port>"]);
      return telnetLines(net, d, args[1], Number(args[2]), "linux");
    case "systemctl": {
      const verb = args[1];
      const svc = (args[2] ?? "").replace(/\.service$/, "");
      const ports = SERVICES[svc];
      if (!verb || !svc) return out(["Usage: sudo systemctl start|stop|status <service>   (nginx, apache2, ssh, telnet, bind9, mysql)"]);
      if (!ports) return out([`Failed to ${verb} ${svc}.service: Unit ${svc}.service not found.`]);
      const running = ports.every((x) => d.services?.includes(x));
      if (verb === "start" || verb === "restart") {
        d.services = [...new Set([...(d.services ?? []), ...ports])].sort((x, y) => x - y);
        return out([], [], true);
      }
      if (verb === "stop") {
        d.services = (d.services ?? []).filter((x) => !ports.includes(x));
        return out([], [], true);
      }
      if (verb === "status") {
        return out([`● ${svc}.service`, `     Active: ${running ? "active (running)" : "inactive (dead)"}`, ...(running ? [`     Listening on port${ports.length > 1 ? "s" : ""} ${ports.join(", ")}`] : [])]);
      }
      return out([`Unknown command verb ${verb}.`]);
    }
    case "ss":
    case "netstat": {
      const list = d.services ?? [];
      return out(["State   Recv-Q  Send-Q   Local Address:Port    Peer Address:Port", ...list.map((x) => `LISTEN  0       128            0.0.0.0:${String(x).padEnd(14)}0.0.0.0:*`)]);
    }
    default:
      return out([`${cmd}: command not found (type help to see what works here)`]);
  }
}

function ipA(d: Device): string[] {
  const p = firstPort(d)!;
  const lines = ["1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536", "    inet 127.0.0.1/8 scope host lo", ""];
  lines.push(`2: ${p.name}: <BROADCAST,MULTICAST${portUp(p) ? ",UP,LOWER_UP" : ""}> mtu 1500 state ${portUp(p) ? "UP" : "DOWN"}`);
  lines.push(`    link/ether ${p.mac} brd ff:ff:ff:ff:ff:ff`);
  if (p.ip && p.prefix !== undefined) {
    const bc = intToIp(((ipToInt(p.ip)! | (~((0xffffffff << (32 - p.prefix)) >>> 0) >>> 0)) >>> 0) >>> 0);
    lines.push(`    inet ${p.ip}/${p.prefix} brd ${p.prefix === 32 ? p.ip : bc} scope global ${p.dhcp ? "dynamic " : ""}${p.name}`);
  }
  return lines;
}

// ---------------------------------------------------------------- router / switch / firewall console

const KW: Record<Mode, string[]> = {
  user: ["enable", "ping", "traceroute", "show", "exit", "help"],
  enable: ["configure", "show", "ping", "traceroute", "disable", "exit", "copy", "write", "help", "clear"],
  config: ["hostname", "interface", "ip", "no", "vlan", "firewall", "exit", "end", "do", "help"],
  if: ["ip", "no", "shutdown", "switchport", "description", "exit", "end", "do", "help"],
  dhcp: ["network", "default-router", "dns-server", "exit", "end", "help"],
  vlan: ["name", "exit", "end", "help"],
};

/** Accept unambiguous abbreviations, like a real console ("conf t", "sh ip int br"). */
function kw(token: string | undefined, options: string[]): string | null {
  if (!token) return null;
  const t = token.toLowerCase();
  if (options.includes(t)) return t;
  const hits = options.filter((o) => o.startsWith(t));
  return hits.length === 1 ? hits[0]! : null;
}

function cli(net: Net, d: Device, sh: Shell, line: string): Out {
  const a = splitArgs(line);
  if (!a.length) return out();
  const bad = (msg = "% Invalid input detected.") => out([msg, "(Type ? or help to see the commands for this mode.)"]);
  if (a[0] === "?" || a[0] === "help") return out(cliHelp(d, sh.mode));
  if (sh.mode !== "user" && sh.mode !== "enable" && kw(a[0], ["do"]) === "do") return cli(net, d, { ...sh, mode: "enable" }, a.slice(1).join(" "));
  const c = kw(a[0], KW[sh.mode]);
  if (!c) return bad(a[0] && KW.enable.includes(a[0].toLowerCase()) && sh.mode === "user" ? "% Type enable first." : undefined);
  const set = (m: Partial<Shell>) => Object.assign(sh, m);

  if (c === "exit") {
    if (sh.mode === "if" || sh.mode === "dhcp" || sh.mode === "vlan") set({ mode: "config", iface: undefined, pool: undefined, vlan: undefined });
    else if (sh.mode === "config") set({ mode: "enable" });
    else if (sh.mode === "enable") set({ mode: "user" });
    return out();
  }
  if (c === "end") {
    set({ mode: "enable", iface: undefined, pool: undefined, vlan: undefined });
    return out();
  }
  if (c === "enable") {
    set({ mode: "enable" });
    return out();
  }
  if (c === "disable") {
    set({ mode: "user" });
    return out();
  }
  if (c === "configure") {
    if (kw(a[1], ["terminal"]) !== "terminal") return bad("% Type: configure terminal");
    set({ mode: "config" });
    return out(["Enter configuration commands, one per line.  End with CNTL/Z."]);
  }
  if (c === "copy" || c === "write") return out(["Building configuration...", "[OK]"]);
  if (c === "clear") {
    d.arp = {};
    d.macTable = {};
    return out([], [], true);
  }
  if (c === "ping") return a[1] ? pingLines(net, d, a[1], 5, "cli") : bad("% Type: ping <ip>");
  if (c === "traceroute") return a[1] ? traceLines(net, d, a[1], "cli") : bad("% Type: traceroute <ip>");
  if (c === "show") return show(net, d, a.slice(1));

  // ---- global configuration
  if (sh.mode === "config") {
    if (c === "hostname") {
      if (!a[1]) return bad();
      d.name = a[1].slice(0, 24);
      return out([], [], true);
    }
    if (c === "interface") {
      const p = findPort(d, a.slice(1).join(""));
      if (!p) return bad(`% No interface "${a.slice(1).join(" ")}". Ports: ${d.ports.map((x) => longPort(x.name)).join(", ")}`);
      set({ mode: "if", iface: p.name });
      return out();
    }
    if (c === "vlan") {
      const n = Number(a[1]);
      if (d.kind !== "switch" || !Number.isInteger(n) || n < 1 || n > 4094) return bad(d.kind !== "switch" ? "% VLANs are configured on switches." : "% VLAN numbers go from 1 to 4094.");
      d.vlanNames = { ...(d.vlanNames ?? {}), [n]: d.vlanNames?.[n] ?? `VLAN${String(n).padStart(4, "0")}` };
      set({ mode: "vlan", vlan: n });
      return out([], [], true);
    }
    if (c === "ip") {
      const sub = kw(a[1], ["route", "dhcp"]);
      if (sub === "route") return ipRoute(d, a.slice(2), false);
      if (sub === "dhcp" && kw(a[2], ["pool"]) === "pool") {
        set({ mode: "dhcp", pool: a[3] ?? "POOL" });
        d.dhcp = d.dhcp ?? { network: "0.0.0.0/32" };
        return out([], [], true);
      }
      return bad();
    }
    if (c === "no") {
      if (kw(a[1], ["ip"]) && kw(a[2], ["route"]) === "route") return ipRoute(d, a.slice(3), true);
      if (kw(a[1], ["firewall"]) === "firewall") {
        const i = Number(a[2]);
        if (!d.rules?.[i - 1]) return bad("% No such rule number. See: show firewall");
        d.rules.splice(i - 1, 1);
        return out([], [], true);
      }
      return bad();
    }
    if (c === "firewall") return firewallCmd(d, a.slice(1));
  }

  // ---- interface configuration
  if (sh.mode === "if") {
    const p = d.ports.find((x) => x.name === sh.iface)!;
    if (c === "shutdown") {
      p.up = false;
      return out([`%LINK-5-CHANGED: Interface ${longPort(p.name)}, changed state to administratively down`], [], true);
    }
    if (c === "description") return out();
    if (c === "no") {
      const what = kw(a[1], ["shutdown", "ip", "switchport"]);
      if (what === "shutdown") {
        p.up = true;
        return out([`%LINK-3-UPDOWN: Interface ${longPort(p.name)}, changed state to up`], [], true);
      }
      if (what === "ip" && kw(a[2], ["address", "nat"]) === "address") {
        delete p.ip;
        delete p.prefix;
        return out([], [], true);
      }
      if (what === "ip" && kw(a[2], ["address", "nat"]) === "nat") {
        delete p.nat;
        return out([], [], true);
      }
      return bad();
    }
    if (c === "ip") {
      const sub = kw(a[1], ["address", "nat"]);
      if (sub === "address") {
        if (d.kind === "switch") return bad("% This switch port works at layer 2: it has no IP address.");
        const addr = a[3] ? `${a[2]} ${a[3]}` : (a[2] ?? "");
        const s = splitAddr(addr);
        if (!s || !isIp(s[0])) return bad("% Type: ip address <ip> <mask>, e.g. ip address 192.168.1.1 255.255.255.0");
        const clash = d.ports.find((o) => o !== p && o.ip && o.prefix !== undefined && networkOf(o.ip, o.prefix) === networkOf(s[0], s[1]));
        if (clash) return bad(`% ${networkOf(s[0], s[1])} overlaps with ${longPort(clash.name)}`);
        p.ip = s[0];
        p.prefix = s[1];
        return out([], [], true);
      }
      if (sub === "nat") {
        const side = kw(a[2], ["inside", "outside"]);
        if (!side) return bad("% Type: ip nat inside | ip nat outside");
        p.nat = side as "inside" | "outside";
        return out([], [], true);
      }
      return bad();
    }
    if (c === "switchport") {
      if (d.kind !== "switch") return bad("% switchport commands are for switch ports.");
      const sub = kw(a[1], ["mode", "access"]);
      if (sub === "mode") {
        const m = kw(a[2], ["access", "trunk"]);
        if (!m) return bad("% Type: switchport mode access | trunk");
        p.trunk = m === "trunk";
        return out([], [], true);
      }
      if (sub === "access" && kw(a[2], ["vlan"]) === "vlan") {
        const n = Number(a[3]);
        if (!Number.isInteger(n) || n < 1 || n > 4094) return bad("% Type: switchport access vlan <1-4094>");
        p.vlan = n;
        p.trunk = false;
        d.vlanNames = { ...(d.vlanNames ?? {}), [n]: d.vlanNames?.[n] ?? `VLAN${String(n).padStart(4, "0")}` };
        return out([], [], true);
      }
      return bad();
    }
  }

  // ---- DHCP pool
  if (sh.mode === "dhcp") {
    const pool = (d.dhcp = d.dhcp ?? { network: "0.0.0.0/32" });
    if (c === "network") {
      const s = splitAddr(a[2] ? `${a[1]} ${a[2]}` : (a[1] ?? ""));
      if (!s) return bad("% Type: network <address> <mask>, e.g. network 192.168.1.0 255.255.255.0");
      pool.network = networkOf(s[0], s[1]);
      return out([], [], true);
    }
    if (c === "default-router") {
      if (!a[1] || !isIp(a[1])) return bad();
      pool.gateway = a[1];
      return out([], [], true);
    }
    if (c === "dns-server") {
      if (!a[1] || !isIp(a[1])) return bad();
      pool.dns = a[1];
      return out([], [], true);
    }
  }

  // ---- VLAN
  if (sh.mode === "vlan" && c === "name") {
    if (!a[1] || sh.vlan === undefined) return bad();
    d.vlanNames = { ...(d.vlanNames ?? {}), [sh.vlan]: a[1].toUpperCase().slice(0, 20) };
    return out([], [], true);
  }
  return bad();
}

function ipRoute(d: Device, a: string[], remove: boolean): Out {
  const [n, m, via] = a;
  const prefix = m ? maskToPrefix(m) : null;
  if (!n || !isIp(n) || prefix === null || !via || !isIp(via)) {
    return out(["% Type: ip route <network> <mask> <next-hop>, e.g. ip route 0.0.0.0 0.0.0.0 10.0.0.2"]);
  }
  const netw = networkOf(n, prefix);
  d.routes = (d.routes ?? []).filter((r) => !(r.net === netw && r.via === via));
  if (!remove) d.routes.push({ net: netw, via });
  return out([], [], true);
}

function firewallCmd(d: Device, a: string[]): Out {
  const usage = ["% Type: firewall allow|deny <any|icmp|tcp|udp> <source> <destination> [port]", "%   e.g. firewall allow tcp any 10.0.2.10 443   or   firewall default deny"];
  if (kw(a[0], ["default"]) === "default") {
    const p = kw(a[1], ["allow", "deny"]);
    if (!p) return out(usage);
    d.policy = p as "allow" | "deny";
    return out([], [], true);
  }
  const action = kw(a[0], ["allow", "deny", "permit"]);
  const proto = kw(a[1], ["any", "icmp", "tcp", "udp", "ip"]);
  const okAddr = (x?: string) => x === "any" || (!!x && parseCidr(x) !== null);
  if (!action || !proto || !okAddr(a[2]) || !okAddr(a[3])) return out(usage);
  const port = a[4] ? Number(a[4]) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return out(usage);
  d.rules = [...(d.rules ?? []), { action: action === "deny" ? "deny" : "allow", proto: proto === "ip" ? "any" : (proto as "any"), src: a[2]!, dst: a[3]!, ...(port ? { port } : {}) }];
  return out([`Rule ${d.rules.length} added.`], [], true);
}

function show(net: Net, d: Device, a: string[]): Out {
  const what = kw(a[0], ["ip", "running-config", "mac", "vlan", "arp", "firewall", "interfaces"]);
  if (what === "ip") {
    const sub = kw(a[1], ["interface", "route", "dhcp", "nat"]);
    if (sub === "interface") return out(ipIntBrief(net, d));
    if (sub === "route") return out(showRoute(d));
    if (sub === "dhcp") return out(["IP address       Client-ID/Hardware address", ...Object.entries(d.leases ?? {}).map(([m, ip]) => `${ip.padEnd(17)}${m}`)]);
    if (sub === "nat") return out(["NAT: inside addresses leaving an 'ip nat outside' interface use that interface's address."]);
  }
  if (what === "running-config") return out(runningConfig(d));
  if (what === "mac") {
    const rows = Object.entries(d.macTable ?? {}).map(([m, e]) => `${String(e.vlan).padStart(4)}    ${dotted(m)}    DYNAMIC     ${shortPort(e.port)}`);
    return out(["          Mac Address Table", "-------------------------------------------", "Vlan    Mac Address       Type        Ports", "----    -----------       --------    -----", ...rows]);
  }
  if (what === "vlan") return out(showVlan(d));
  if (what === "arp") {
    return out(["Protocol  Address          Hardware Addr   Interface", ...Object.entries(d.arp ?? {}).map(([ip, m]) => `Internet  ${ip.padEnd(17)}${dotted(m)}  ${longPort(d.ports.find((p) => p.ip && p.prefix !== undefined && inCidr(ip, networkOf(p.ip, p.prefix)))?.name ?? "")}`)]);
  }
  if (what === "firewall") {
    const rules = d.rules ?? [];
    return out([
      `Default: ${(d.policy ?? (d.kind === "firewall" ? "deny" : "allow")).toUpperCase()}`,
      ...(rules.length ? rules.map((r, i) => `${String(i + 1).padStart(3)}  ${r.action.toUpperCase().padEnd(6)}${r.proto.padEnd(6)}${r.src.padEnd(18)}${r.dst.padEnd(18)}${r.port ?? ""}`) : ["  (no rules)"]),
    ]);
  }
  if (what === "interfaces") return out(ipIntBrief(net, d));
  return out(["% Try: show ip interface brief | show ip route | show running-config | show mac address-table | show vlan brief | show arp | show firewall"]);
}

const dotted = (m: string) => {
  const h = m.replace(/:/g, "");
  return `${h.slice(0, 4)}.${h.slice(4, 8)}.${h.slice(8, 12)}`;
};

function linkState(net: Net, d: Device, p: Port): [string, string] {
  if (!portUp(p)) return ["administratively down", "down"];
  const other = peer(net, d.id, p.name);
  const od = other && net.devices.find((x) => x.id === other[0]);
  const op = od?.ports.find((x) => x.name === other![1]);
  return op && portUp(op) ? ["up", "up"] : ["down", "down"];
}

function ipIntBrief(net: Net, d: Device): string[] {
  return [
    "Interface              IP-Address      OK? Method Status                Protocol",
    ...d.ports.map((p) => {
      const [st, pr] = linkState(net, d, p);
      return `${longPort(p.name).padEnd(23)}${(p.ip ?? "unassigned").padEnd(16)}YES ${(p.ip ? "manual" : "unset").padEnd(7)}${st.padEnd(22)}${pr}`;
    }),
  ];
}

function showRoute(d: Device): string[] {
  const lines = ["Codes: C - connected, S - static, * - candidate default", ""];
  const def = (d.routes ?? []).find((r) => r.net === "0.0.0.0/0");
  lines.push(def ? `Gateway of last resort is ${def.via} to network 0.0.0.0` : "Gateway of last resort is not set", "");
  for (const p of d.ports) {
    if (p.ip && p.prefix !== undefined && portUp(p)) lines.push(`C     ${networkOf(p.ip, p.prefix)} is directly connected, ${longPort(p.name)}`);
  }
  for (const r of d.routes ?? []) lines.push(`${r.net === "0.0.0.0/0" ? "S*" : "S "}    ${r.net} [1/0] via ${r.via}`);
  return lines;
}

function showVlan(d: Device): string[] {
  if (d.kind !== "switch") return ["% VLANs live on switches."];
  const ids = new Set<number>([1, ...Object.keys(d.vlanNames ?? {}).map(Number), ...d.ports.map((p) => p.vlan ?? 1)]);
  const lines = ["VLAN Name                             Status    Ports", "---- -------------------------------- --------- -------------------------------"];
  for (const id of [...ids].sort((x, y) => x - y)) {
    const ports = d.ports.filter((p) => !p.trunk && (p.vlan ?? 1) === id).map((p) => shortPort(p.name));
    lines.push(`${String(id).padEnd(5)}${(id === 1 ? "default" : d.vlanNames?.[id] ?? `VLAN${String(id).padStart(4, "0")}`).padEnd(33)}active    ${ports.join(", ")}`);
  }
  const trunks = d.ports.filter((p) => p.trunk).map((p) => shortPort(p.name));
  if (trunks.length) lines.push("", `Trunk ports (carry every VLAN): ${trunks.join(", ")}`);
  return lines;
}

function runningConfig(d: Device): string[] {
  const lines = ["Building configuration...", "", "!", `hostname ${d.name}`, "!"];
  for (const p of d.ports) {
    lines.push(`interface ${longPort(p.name)}`);
    if (d.kind === "switch") {
      if (p.trunk) lines.push(" switchport mode trunk");
      else if ((p.vlan ?? 1) !== 1) lines.push(" switchport mode access", ` switchport access vlan ${p.vlan}`);
    } else if (p.ip && p.prefix !== undefined) lines.push(` ip address ${p.ip} ${prefixToMask(p.prefix)}`);
    else lines.push(" no ip address");
    if (p.nat) lines.push(` ip nat ${p.nat}`);
    lines.push(portUp(p) ? " no shutdown" : " shutdown", "!");
  }
  for (const r of d.routes ?? []) {
    const [n, pr] = r.net.split("/");
    lines.push(`ip route ${n} ${prefixToMask(Number(pr))} ${r.via}`);
  }
  if (d.dhcp && d.dhcp.network !== "0.0.0.0/32") {
    const [n, pr] = d.dhcp.network.split("/");
    lines.push("!", "ip dhcp pool LAN", ` network ${n} ${prefixToMask(Number(pr))}`);
    if (d.dhcp.gateway) lines.push(` default-router ${d.dhcp.gateway}`);
    if (d.dhcp.dns) lines.push(` dns-server ${d.dhcp.dns}`);
  }
  (d.rules ?? []).forEach((r) => lines.push(`firewall ${r.action} ${r.proto} ${r.src} ${r.dst}${r.port ? ` ${r.port}` : ""}`));
  if (d.kind === "firewall" || d.policy) lines.push(`firewall default ${d.policy ?? "deny"}`);
  lines.push("!", "end");
  return lines;
}

function cliHelp(d: Device, mode: Mode): string[] {
  const h: Record<Mode, string[]> = {
    user: ["enable                 go to privileged mode (#)", "show ...               look at the settings", "ping <ip>, traceroute <ip>"],
    enable: [
      "configure terminal     start changing settings",
      "show ip interface brief | show ip route | show running-config",
      d.kind === "switch" ? "show mac address-table | show vlan brief" : "show arp | show ip dhcp binding | show firewall",
      "ping <ip>, traceroute <ip>, copy running-config startup-config",
    ],
    config: [
      "interface <name>       e.g. interface g0/0, interface fa0/1",
      "hostname <name>",
      ...(d.kind === "switch" ? ["vlan <n>               create a VLAN"] : ["ip route <net> <mask> <next-hop>", "ip dhcp pool <name>    be a DHCP server", "firewall allow|deny <proto> <src> <dst> [port]", "firewall default allow|deny", "no firewall <n>"]),
      "exit / end",
    ],
    if: d.kind === "switch"
      ? ["switchport mode access | trunk", "switchport access vlan <n>", "shutdown / no shutdown", "exit / end"]
      : ["ip address <ip> <mask>", "no ip address", "ip nat inside | ip nat outside", "shutdown / no shutdown", "exit / end"],
    dhcp: ["network <address> <mask>", "default-router <ip>", "dns-server <ip>", "exit"],
    vlan: ["name <NAME>", "exit"],
  };
  return h[mode];
}

// ---------------------------------------------------------------- entry point

export function splitArgs(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

/** Run one command line on a device. */
export function run(net: Net, d: Device, sh: Shell, line: string): Out {
  try {
    if (sh.kind === "windows") return windows(net, d, line);
    if (sh.kind === "linux") return linux(net, d, line);
    return cli(net, d, sh, line);
  } catch (e) {
    return out([`(simulator error: ${(e as Error).message})`]);
  }
}

// Re-exported for the UI.
export { filter, isIp, maskToPrefix, prefixToMask };
