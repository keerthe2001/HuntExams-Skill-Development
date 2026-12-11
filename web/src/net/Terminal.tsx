// A terminal window for one device: Command Prompt, bash or a router console.
// Output keeps the newest lines at the bottom (like a real terminal); the wheel scrolls back.
import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import type { Device, Net } from "./model";
import type { Hop } from "./sim";
import { type Shell, newShell, prompt, run } from "./terminal";

export type TermState = { shell: Shell; lines: { text: string; kind: "in" | "out" }[]; history: string[] };

export function initTerm(d: Device): TermState {
  const shell = newShell(d);
  const hello =
    shell.kind === "windows"
      ? ["Microsoft Windows [simulated]", "Type help to see the commands you can use.", ""]
      : shell.kind === "linux"
        ? [`Welcome to ${d.name.toLowerCase()} (Linux, simulated). Type help.`, ""]
        : [`${d.name} console (simulated). Type enable, then ? for commands.`, ""];
  return { shell, lines: hello.map((text) => ({ text, kind: "out" as const })), history: [] };
}

type Props = {
  net: Net;
  device: Device;
  state: TermState;
  onState: (s: TermState) => void;
  onRun: (hops: Hop[], changed: boolean) => void;
  suggestions?: string[];
};

export function Terminal({ net, device, state, onState, onRun, suggestions }: Props) {
  const [line, setLine] = useState("");
  const [hi, setHi] = useState(-1);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [state.lines.length]);

  const exec = (cmd: string) => {
    const shell = { ...state.shell };
    const p = prompt(device, shell);
    const res = run(net, device, shell, cmd);
    const lines = res.clear ? [] : [...state.lines, { text: `${p} ${cmd}`, kind: "in" as const }, ...res.lines.map((text) => ({ text, kind: "out" as const }))];
    onState({ shell, lines: lines.slice(-400), history: cmd.trim() ? [...state.history.filter((h) => h !== cmd), cmd].slice(-50) : state.history });
    onRun(res.hops, res.changed);
    setLine("");
    setHi(-1);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      exec(line);
    } else if (e.key === "ArrowUp" && state.history.length) {
      e.preventDefault();
      const i = hi < 0 ? state.history.length - 1 : Math.max(0, hi - 1);
      setHi(i);
      setLine(state.history[i]!);
    } else if (e.key === "ArrowDown" && hi >= 0) {
      e.preventDefault();
      const i = hi + 1;
      if (i >= state.history.length) {
        setHi(-1);
        setLine("");
      } else {
        setHi(i);
        setLine(state.history[i]!);
      }
    }
  };

  return (
    <div className={`nt nt-${state.shell.kind}`} onClick={() => input.current?.focus()}>
      <div className="nt-out" ref={box} aria-live="polite">
        {state.lines.map((l, i) => <div key={i} className={l.kind === "in" ? "in" : l.text.startsWith("(") ? "why" : ""}>{l.text || " "}</div>)}
      </div>
      <label className="nt-line">
        <span className="nt-prompt">{prompt(device, state.shell)}</span>
        <input ref={input} value={line} onChange={(e) => setLine(e.target.value)} onKeyDown={onKey} spellCheck={false} autoCapitalize="off" autoComplete="off" aria-label={`Command for ${device.name}`} />
      </label>
      {suggestions && suggestions.length > 0 && (
        <div className="nt-try" aria-label="Commands to try">
          {suggestions.map((s) => <button key={s} type="button" onClick={(e) => { e.stopPropagation(); exec(s); }}>{s}</button>)}
        </div>
      )}
    </div>
  );
}
