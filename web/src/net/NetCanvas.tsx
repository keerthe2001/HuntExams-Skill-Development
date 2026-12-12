// Draws a network and animates packets along the cables, hop by hop.
// Positions are percentages; sizes come from the space available and the distance between
// devices, so nothing overlaps at any screen size.
import "./net.css";

import { type PointerEvent as RPointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";

import { type Device, type Kind, type Net, portUp, splitEnd } from "./model";
import type { Hop } from "./sim";

export function KindIcon({ kind }: { kind: Kind }) {
  const common = { fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  switch (kind) {
    case "pc":
      return <svg viewBox="0 0 24 24" {...common}><rect x="3" y="4" width="18" height="12" rx="1.5" /><path d="M9 20h6M12 16v4" /></svg>;
    case "laptop":
      return <svg viewBox="0 0 24 24" {...common}><rect x="5" y="5" width="14" height="10" rx="1.2" /><path d="M2.5 18.5h19l-1.5-3.5H4z" /></svg>;
    case "server":
      return <svg viewBox="0 0 24 24" {...common}><rect x="4" y="3" width="16" height="7" rx="1.5" /><rect x="4" y="14" width="16" height="7" rx="1.5" /><path d="M8 6.5h.01M8 17.5h.01M12 6.5h5M12 17.5h5" /></svg>;
    case "switch":
      return <svg viewBox="0 0 24 24" {...common}><rect x="2.5" y="7" width="19" height="10" rx="2" /><path d="M6 11h2M10 11h2M14 11h2M6 14h2M10 14h2M14 14h2" /><path d="M18.5 11.5v2" /></svg>;
    case "router":
      return <svg viewBox="0 0 24 24" {...common}><circle cx="12" cy="12" r="9" /><path d="M12 6v5M9.5 8.5 12 6l2.5 2.5M12 18v-5M9.5 15.5 12 18l2.5-2.5M6 12h4M18 12h-4" /></svg>;
    case "firewall":
      return <svg viewBox="0 0 24 24" {...common}><rect x="3" y="4" width="18" height="16" rx="1.5" /><path d="M3 9.5h18M3 14.5h18M9 4v5.5M15 9.5v5M9 14.5V20M15 4v5.5" /></svg>;
    case "internet":
      return <svg viewBox="0 0 24 24" {...common}><path d="M7 18a5 5 0 0 1-.6-9.96A6 6 0 0 1 18 7a4.5 4.5 0 0 1 0 11z" /><path d="M9 14h6M12 11v6" /></svg>;
  }
}

export type Anim = { hops: Hop[]; key: number } | null;

type Props = {
  net: Net;
  anim?: Anim;
  selected?: string | null;
  onSelect?: (id: string) => void;
  visible?: Set<string> | null;
  notes?: Record<string, string>;
  marks?: Record<string, "good" | "bad" | "active">;
  onMove?: (id: string, x: number, y: number) => void;
  highlight?: string | null; // first device picked when connecting
  showPorts?: boolean;
  onAnimDone?: (ok: boolean) => void;
  speed?: number; // ms per cable
};

type Seg = { from: string; to: string; kind: Hop["kind"]; label: string } | { fail: string };

const addr = (d: Device) => {
  if (d.kind === "switch") return "";
  if (d.kind === "internet") return d.hosts ? `${Object.keys(d.hosts).length} sites` : "";
  return d.ports.filter((p) => p.ip && p.prefix !== undefined).slice(0, d.kind === "router" || d.kind === "firewall" ? 3 : 1).map((p) => `${p.ip}/${p.prefix}`).join(" · ");
};

export function NetCanvas({ net, anim, selected, onSelect, visible, notes, marks, onMove, highlight, showPorts, onAnimDone, speed = 420 }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 600, h: 400 });
  // Real rendered footprints of the devices (box plus labels), measured after each render.
  const devEls = useRef(new Map<string, HTMLElement>());
  const [meas, setMeas] = useState<Record<string, { w: number; h: number }>>({});
  useLayoutEffect(() => {
    let changed = false;
    const next: Record<string, { w: number; h: number }> = {};
    devEls.current.forEach((el, id) => {
      const m = { w: el.offsetWidth, h: el.offsetHeight };
      next[id] = m;
      const old = meas[id];
      if (!old || Math.abs(old.w - m.w) > 1 || Math.abs(old.h - m.h) > 1) changed = true;
    });
    if (changed) setMeas(next);
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const fit = () => setSize({ w: el.clientWidth || 600, h: el.clientHeight || 400 });
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const shown = net.devices.filter((d) => !visible || visible.has(d.id));
  // Tall, narrow canvases (phones) turn the drawing a quarter: left-to-right becomes top-to-bottom.
  const portrait = size.w < size.h * 0.85;
  const pct = (d: Device) => (portrait ? { x: d.y, y: d.x } : { x: d.x, y: d.y });
  const raw = (d: Device) => ({ x: (pct(d).x / 100) * size.w, y: (pct(d).y / 100) * size.h });
  // Box size from the closest pair of devices, so boxes never collide.
  let minGap = Infinity;
  for (let i = 0; i < shown.length; i++) {
    for (let j = i + 1; j < shown.length; j++) {
      const a = raw(shown[i]!), b = raw(shown[j]!);
      minGap = Math.min(minGap, Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y) * 1.6));
    }
  }
  const box = Math.round(Math.max(34, Math.min(minGap * 0.4, size.h * 0.17, size.w * 0.16, 84)));
  const fs = Math.max(12, Math.min(16, box * 0.24));
  // Label widths (name and address lines), estimated from their length.
  const labelW = (d: Device, withIp: boolean) => Math.max(box, d.name.length * fs * 0.58, withIp ? addr(d).length * Math.max(12, fs * 0.82) * 0.62 : 0) + 8;
  const labelH = (withIp: boolean) => fs * 1.2 + (withIp ? Math.max(12, fs * 0.82) * 1.25 : 0) + 6;
  // Keep every label inside: map positions into a padded inner area.
  const widest = Math.max(box + 8, ...shown.map((d) => labelW(d, true)));
  // In scenes the nudging below keeps labels inside, so the drawing can use more of the canvas.
  const padX = onMove ? Math.min(size.w * 0.3, widest / 2 + 4) : Math.min(size.w * 0.2, box / 2 + 36);
  const padTop = box / 2 + 26; // room for a packet label above a box
  const padBottom = box / 2 + labelH(onMove ? true : false) + 12;
  const innerW = Math.max(0, size.w - 2 * padX), innerH = Math.max(0, size.h - padTop - padBottom);
  // Scenes stretch their drawing to fill the canvas (the playground keeps exact positions for dragging).
  const span = (vals: number[]) => {
    const lo = Math.min(...vals), hi = Math.max(...vals);
    return hi - lo < 8 ? { lo: (lo + hi) / 2 - 50, k: 1 } : { lo, k: 100 / (hi - lo) };
  };
  const all = net.devices.map(pct);
  const sx = onMove || !all.length ? { lo: 0, k: 1 } : span(all.map((q) => q.x));
  const sy = onMove || !all.length ? { lo: 0, k: 1 } : span(all.map((q) => q.y));
  const place = (d: Device) => {
    const q = pct(d);
    return { x: padX + ((q.x - sx.lo) * sx.k / 100) * innerW, y: padTop + ((q.y - sy.lo) * sy.k / 100) * innerH };
  };
  // If labels would still collide, show only names (addresses stay on the selected device).
  let compact = false;
  for (let i = 0; i < shown.length && !compact; i++) {
    for (let j = i + 1; j < shown.length; j++) {
      const a = shown[i]!, b = shown[j]!;
      const pa = place(a), pb = place(b);
      const dx = Math.abs(pa.x - pb.x), dy = Math.abs(pa.y - pb.y);
      if (dx < (labelW(a, true) + labelW(b, true)) / 2 && dy < box + labelH(true)) { compact = true; break; }
    }
  }
  // Each device's footprint: box, name, address and any note under it.
  const noteFs = Math.max(12, fs * 0.82);
  const foot = (d: Device) => {
    const ip = !!addr(d) && (!compact || selected === d.id);
    const note = notes?.[d.id];
    const noteMax = noteFs * 0.6 * 26 + 16;
    const noteW = note ? Math.min(noteMax, note.length * noteFs * 0.6 + 16) : 0;
    const noteH = note ? Math.ceil((note.length * noteFs * 0.6 + 16) / noteMax) * noteFs * 1.3 + 10 : 0;
    const m = meas[d.id];
    return m ? { w: m.w + 4, h: m.h + 2 } : { w: Math.max(labelW(d, ip), noteW), h: box + labelH(ip) - 6 + noteH };
  };
  // Nudge apart any footprints that still overlap, staying inside the canvas.
  const at = new Map<string, { x: number; y: number }>();
  for (const d of shown) at.set(d.id, place(d));
  if (!onMove && size.w > 0) {
    const fp = new Map(shown.map((d) => [d.id, foot(d)]));
    for (let it = 0; it < 40; it++) {
      let moved = false;
      for (let i = 0; i < shown.length; i++) {
        for (let j = i + 1; j < shown.length; j++) {
          const A = shown[i]!, B = shown[j]!;
          const pa = at.get(A.id)!, pb = at.get(B.id)!, fa = fp.get(A.id)!, fb = fp.get(B.id)!;
          const ox = (fa.w + fb.w) / 2 + 6 - Math.abs(pa.x - pb.x);
          // Vertical extent: from the box top to the bottom of the label stack.
          const [top, bot, ft] = pa.y <= pb.y ? [pa, pb, fa] : [pb, pa, fb];
          const oy = ft.h - box / 2 + box / 2 + 6 - (bot.y - top.y);
          if (ox <= 0 || oy <= 0) continue;
          moved = true;
          // Push along the line between the two, so rows stay rows and columns stay columns.
          if (Math.abs(pa.x - pb.x) * 1.4 >= Math.abs(pa.y - pb.y) ? ox < oy * 3 : ox * 3 < oy) {
            const s = pa.x <= pb.x ? 1 : -1;
            pa.x -= (s * ox) / 2; pb.x += (s * ox) / 2;
          } else {
            top.y -= oy / 2; bot.y += oy / 2;
          }
        }
      }
      for (const d of shown) {
        const p = at.get(d.id)!, f = fp.get(d.id)!;
        p.x = Math.min(size.w - f.w / 2 - 8, Math.max(f.w / 2 + 8, p.x));
        p.y = Math.min(size.h - (f.h - box / 2) - 10, Math.max(box / 2 + 4, p.y));
      }
      if (!moved) break;
    }
  }
  const pos = (d: Device) => at.get(d.id) ?? place(d);

  // ---------------------------------------------------------------- packet animation
  const [pkt, setPkt] = useState<{ x: number; y: number; kind: Hop["kind"]; label: string; ms: number } | null>(null);
  const [burst, setBurst] = useState<{ id: string; n: number } | null>(null);
  const timers = useRef<number[]>([]);
  const byId = (id: string) => net.devices.find((d) => d.id === id);
  useEffect(() => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
    setPkt(null);
    setBurst(null);
    if (!anim || !anim.hops.length) return;
    const segs: Seg[] = [];
    for (const h of anim.hops) {
      if (!h.ok && h.path.length <= 1) {
        segs.push({ fail: h.path[0]! });
        continue;
      }
      for (let i = 0; i + 1 < h.path.length; i++) segs.push({ from: h.path[i]!, to: h.path[i + 1]!, kind: h.kind, label: h.label });
      if (!h.ok) segs.push({ fail: h.path[h.path.length - 1]! });
    }
    const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const ms = reduce ? 0 : segs.length > 30 ? Math.max(120, speed * 0.35) : segs.length > 16 ? speed * 0.6 : speed;
    let t = 0;
    let failed = false;
    for (const s of segs) {
      if ("fail" in s) {
        failed = true;
        timers.current.push(window.setTimeout(() => setBurst({ id: s.fail, n: Math.random() }), t));
        t += ms;
        continue;
      }
      const a = byId(s.from), b = byId(s.to);
      if (!a || !b) continue;
      timers.current.push(window.setTimeout(() => setPkt({ ...pos(a), kind: s.kind, label: s.label, ms: 0 }), t));
      timers.current.push(window.setTimeout(() => setPkt({ ...pos(b), kind: s.kind, label: s.label, ms }), t + 30));
      t += ms + 40;
    }
    timers.current.push(window.setTimeout(() => { setPkt(null); onAnimDone?.(!failed); }, t + 120));
    return () => timers.current.forEach((x) => window.clearTimeout(x));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anim?.key]);

  // ---------------------------------------------------------------- dragging (playground)
  const drag = useRef<{ id: string; moved: boolean } | null>(null);
  const onDown = (e: RPointerEvent, id: string) => {
    if (!onMove) return;
    drag.current = { id, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onDrag = (e: RPointerEvent) => {
    if (!drag.current || !onMove || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const px = Math.min(100, Math.max(0, ((e.clientX - r.left - padX) / Math.max(1, innerW)) * 100));
    const py = Math.min(100, Math.max(0, ((e.clientY - r.top - padTop) / Math.max(1, innerH)) * 100));
    const [x, y] = portrait ? [py, px] : [px, py];
    drag.current.moved = true;
    onMove(drag.current.id, Math.round(x * 10) / 10, Math.round(y * 10) / 10);
  };
  const onUp = (id: string) => {
    const d = drag.current;
    drag.current = null;
    if (!d?.moved) onSelect?.(id);
  };

  return (
    <div className="nc" ref={ref} style={{ ["--box" as string]: `${box}px`, ["--fs" as string]: `${fs}px` }}>
      <svg className="nc-wires" width={size.w} height={size.h} aria-hidden="true">
        {net.links.map((l, i) => {
          const [ai, ap] = splitEnd(l.a), [bi, bp] = splitEnd(l.b);
          const a = byId(ai), b = byId(bi);
          if (!a || !b || (visible && (!visible.has(ai) || !visible.has(bi)))) return null;
          const pa = pos(a), pb = pos(b);
          const up = (a.ports.find((p) => p.name === ap) ?? { up: true }) as { up?: boolean };
          const up2 = (b.ports.find((p) => p.name === bp) ?? { up: true }) as { up?: boolean };
          const down = up.up === false || up2.up === false;
          // On short, flat cables the two port names would touch: put the second one under the wire.
          const len = Math.hypot(pb.x - pa.x, pb.y - pa.y);
          const flat = Math.abs(pb.y - pa.y) < Math.abs(pb.x - pa.x) * 0.6;
          const tight = flat && len - box < (ap.length + bp.length) * 7.5 + 24;
          const lbl = (from: typeof pa, to: typeof pb, text: string, below = false) => {
            // Start past the device's name when the cable leaves downwards.
            const down = Math.max(0, (to.y - from.y) / Math.max(1, len));
            const k = Math.min(0.42, (box * 0.95 + down * (fs * 1.4 + 18)) / Math.max(1, len));
            return <text x={from.x + (to.x - from.x) * k} y={from.y + (to.y - from.y) * k + (below ? 18 : -6)} className="nc-port">{text}</text>;
          };
          return (
            <g key={i}>
              <line x1={pa.x} y1={pa.y} x2={pb.x} y2={pb.y} className={`nc-wire ${l.fiber ? "fiber" : ""} ${down ? "down" : ""}`} />
              {showPorts && lbl(pa, pb, ap)}
              {showPorts && lbl(pb, pa, bp, tight)}
            </g>
          );
        })}
      </svg>
      {shown.map((d) => {
        const p = pos(d);
        const mark = marks?.[d.id];
        const anyUp = d.ports.some((x) => portUp(x));
        return (
          <button
            key={d.id}
            ref={(el) => { if (el) devEls.current.set(d.id, el); else devEls.current.delete(d.id); }}
            type="button"
            className={`nc-dev k-${d.kind} ${selected === d.id ? "sel" : ""} ${highlight === d.id ? "pick" : ""} ${mark ?? ""} ${anyUp ? "" : "off"}`}
            style={{ left: p.x, top: p.y }}
            onPointerDown={(e) => onDown(e, d.id)}
            onPointerMove={onDrag}
            onPointerUp={() => onUp(d.id)}
            onClick={(e) => { if (!onMove) { e.preventDefault(); onSelect?.(d.id); } }}
            aria-label={`${d.name}${addr(d) ? `, ${addr(d)}` : ""}`}
          >
            <span className="nc-box"><KindIcon kind={d.kind} /></span>
            <span className="nc-name">{d.name}</span>
            {addr(d) && (!compact || selected === d.id) && <span className="nc-ip">{addr(d)}</span>}
            {notes?.[d.id] && <span className="nc-note">{notes[d.id]}</span>}
            {burst?.id === d.id && <span key={burst.n} className="nc-burst" aria-hidden="true">✗</span>}
          </button>
        );
      })}
      {pkt && (
        <span className={`nc-pkt ${pkt.kind}`} style={{ left: pkt.x, top: pkt.y, transition: pkt.ms ? `left ${pkt.ms}ms linear, top ${pkt.ms}ms linear` : "none" }}>
          <i />
          <b>{pkt.label}</b>
        </span>
      )}
    </div>
  );
}
