// The free network playground: start from a template or from nothing, build any network,
// configure it and test it. Saved in this browser; export/import as a file to share.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { useTitle } from "@/lib/util";

import { buildNet } from "./build";
import type { Net } from "./model";
import { NetLab } from "./NetLab";
import { TEMPLATES } from "./templates";

const KEY = "hx-net-playground-v1";

function load(): Net | null {
  try {
    const raw = localStorage.getItem(KEY);
    const n = raw ? (JSON.parse(raw) as Net) : null;
    return n && Array.isArray(n.devices) && Array.isArray(n.links) ? n : null;
  } catch {
    return null;
  }
}

export function Playground() {
  useTitle("Network playground");
  const [start, setStart] = useState<{ net: Net; key: number }>(() => ({ net: load() ?? buildNet(TEMPLATES[1]!.spec), key: 0 }));
  const [note, setNote] = useState("");
  const latest = useRef<Net>(start.net);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    document.documentElement.classList.add("in-player");
    return () => document.documentElement.classList.remove("in-player");
  }, []);

  const save = (n: Net) => {
    latest.current = n;
    try {
      localStorage.setItem(KEY, JSON.stringify(n));
    } catch {
      /* private mode: the network just isn't kept */
    }
  };
  const use = (n: Net, msg: string) => {
    setStart((s) => ({ net: n, key: s.key + 1 }));
    save(n);
    setNote(msg);
  };
  const exportFile = () => {
    const blob = new Blob([JSON.stringify(latest.current, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "my-network.json";
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const importFile = async (f: File) => {
    try {
      const n = JSON.parse(await f.text()) as Net;
      if (!Array.isArray(n.devices) || !Array.isArray(n.links)) throw new Error("not a network file");
      use(n, `Opened ${f.name}.`);
    } catch {
      setNote("That file isn't a network saved from this playground.");
    }
  };

  return (
    <div className="p-root pg">
      <header className="p-top">
        <Link to="/" className="p-logo" aria-label="HuntExams home"><span className="mark" aria-hidden="true" /><span>HuntExams</span></Link>
        <Link to="/networking" className="pg-back">Networking course</Link>
        <h1 className="pg-title">Network playground</h1>
        <span className="p-grow" />
        <label className="pg-tpl">
          <span>Start from</span>
          <select value="" onChange={(e) => { const t = TEMPLATES.find((x) => x.id === e.target.value); if (t) use(buildNet(t.spec), `${t.title}: ${t.summary}`); }} aria-label="Start from a template">
            <option value="">a template…</option>
            {TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
            <option value="__blank" disabled>──────</option>
          </select>
        </label>
        <button type="button" className="pg-btn" onClick={() => use({ devices: [], links: [] }, "An empty canvas. Add devices from the toolbar.")}>Empty</button>
        <button type="button" className="pg-btn" onClick={exportFile}>Save file</button>
        <button type="button" className="pg-btn" onClick={() => file.current?.click()}>Open file</button>
        <input ref={file} type="file" accept="application/json,.json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ""; }} />
      </header>
      {note && <p className="pg-note" role="status">{note}<button type="button" onClick={() => setNote("")} aria-label="Close">✕</button></p>}
      <main className="pg-main">
        <NetLab key={start.key} mode="play" initial={start.net} onSave={save} />
      </main>
    </div>
  );
}
