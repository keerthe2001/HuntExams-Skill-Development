// Checks every networking lesson with the real simulator:
//  - every scene and Try scene plays (with each switch on and off) without errors
//  - every lab starts with at least one goal unmet, and its solution commands meet every goal
// Run with: pnpm check-network (needs the API's Python environment to read the YAML).
import { execSync } from "node:child_process";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildNet } from "./build";
import { checkGoal } from "./goals";
import type { NetLabSpec } from "./NetLab";
import { clone } from "./model";
import { connect, dhcp, resolve, roundTrip, trace } from "./sim";
import { newShell, run } from "./terminal";

const enabled = process.env.NET_CONTENT === "1";

type Step = Record<string, unknown> & { at: number; caption: string };
type SceneLike = { engine: string; net?: Parameters<typeof buildNet>[0]; steps: Step[]; switches?: { id: string; if_off?: unknown[]; if_on?: unknown[] }[] };
type TopicLike = { slug: string; body: { scenes: SceneLike[]; try_scene?: SceneLike; net_lab?: NetLabSpec } };

function loadTopics(): TopicLike[] {
  const api = join(__dirname, "../../../api");
  const json = execSync(
    `uv run --quiet python -c "import json; from pathlib import Path; from app.content import load_content_tree; t = load_content_tree(Path('content/courses/networking')); print(json.dumps([x for lv in t['levels'] for x in lv['topics']]))"`,
    { cwd: api, env: { ...process.env, HX_SECRET_KEY: "x".repeat(40) }, maxBuffer: 64 * 1024 * 1024 },
  ).toString();
  return JSON.parse(json) as TopicLike[];
}

function playScene(s: SceneLike, sw: Record<string, boolean>): void {
  const net = buildNet(s.net!);
  const ids = new Set(net.devices.map((d) => d.id));
  for (const sv of s.switches ?? []) {
    for (const p of ((sw[sv.id] ?? true) ? sv.if_on ?? [] : sv.if_off ?? []) as ({ dev: string; port?: string } & Record<string, unknown>)[]) {
      expect(ids.has(p.dev), `switch ${sv.id} patches unknown device ${p.dev}`).toBe(true);
      const d = net.devices.find((x) => x.id === p.dev)!;
      const target = (p.port ? d.ports.find((x) => x.name === p.port) : d) as Record<string, unknown> | undefined;
      expect(target, `switch ${sv.id}: no port ${p.port} on ${p.dev}`).toBeTruthy();
      for (const [k, v] of Object.entries(p)) if (k !== "dev" && k !== "port") { if (v === null) delete target![k]; else target![k] = v; }
    }
  }
  for (const st of s.steps) {
    const when = st.when as string | undefined;
    if (when) {
      const on = sw[when.replace(/^!/, "")] ?? true;
      if (when.startsWith("!") ? on : !on) continue;
    }
    for (const id of (st.show as string[] | undefined) ?? []) expect(ids.has(id), `show: unknown device ${id}`).toBe(true);
    const ping = st.ping as { from: string; to: string } | undefined;
    if (ping) {
      expect(ids.has(ping.from)).toBe(true);
      const ip = /^\d/.test(ping.to) ? ping.to : resolve(net, ping.from, ping.to).ip;
      if (ip) roundTrip(net, ping.from, ip);
    }
    const tr = st.trace as { from: string; to: string } | undefined;
    if (tr) trace(net, tr.from, tr.to);
    const tcp = st.tcp as { from: string; to: string; port: number } | undefined;
    if (tcp) connect(net, tcp.from, tcp.to, tcp.port);
    const dns = st.dns as { from: string; name: string } | undefined;
    if (dns) resolve(net, dns.from, dns.name);
    if (st.dhcp) dhcp(net, st.dhcp as string);
  }
}

describe.skipIf(!enabled)("networking course content", () => {
  const topics = enabled ? loadTopics() : [];
  it("has topics", () => expect(topics.length).toBeGreaterThan(0));
  for (const t of topics) {
    describe(t.slug, () => {
      it("scenes play with every switch on and off", () => {
        for (const s of [...t.body.scenes, ...(t.body.try_scene ? [t.body.try_scene] : [])]) {
          if (s.engine !== "net") continue;
          expect(s.net, "net scene needs a net").toBeTruthy();
          playScene(s, {});
          for (const sv of s.switches ?? []) playScene(s, { [sv.id]: false });
          if ((s.switches ?? []).length > 1) playScene(s, Object.fromEntries((s.switches ?? []).map((x) => [x.id, false])));
        }
      });
      if (t.body.net_lab) {
        it("lab starts unsolved and its solution meets every goal", () => {
          const lab = t.body.net_lab!;
          const net = buildNet(lab.net);
          const start = lab.goals.map((g) => checkGoal(net, g).met);
          expect(start.every(Boolean), "the lab is already solved before you start").toBe(false);
          const shells = new Map<string, ReturnType<typeof newShell>>();
          for (const s of lab.solution ?? []) {
            const d = net.devices.find((x) => x.id === s.dev);
            expect(d, `solution uses unknown device ${s.dev}`).toBeTruthy();
            if (!shells.has(d!.id)) shells.set(d!.id, newShell(d!));
            const out = run(net, d!, shells.get(d!.id)!, s.cmd);
            const text = out.lines.join("\n");
            expect(text, `"${s.cmd}" on ${s.dev} failed:\n${text}`).not.toMatch(/Invalid input|not recognized|command not found|syntax supplied|simulator error|Error:/);
          }
          for (const g of lab.goals) {
            const r = checkGoal(clone(net), g);
            expect(r.met, `goal "${g.text}" not met after the solution: ${r.why}`).toBe(true);
          }
          for (const [dev, cmds] of Object.entries(lab.tryCommands ?? {})) {
            expect(net.devices.some((d) => d.id === dev), `tryCommands for unknown device ${dev}`).toBe(true);
            expect(cmds.length).toBeGreaterThan(0);
          }
        });
      }
    });
  }
});
