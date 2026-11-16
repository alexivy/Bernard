import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// pi-a2a 0.8.0 registers deferred tools, but this Pi install has no tool_search.
// Explicitly select the existing native tools using Pi's supported loadout API.
export default function a2aClientVisibility(pi: ExtensionAPI) {
  pi.on("session_start", async () => {
    const all = new Set(pi.getAllTools().map(t => t.name));
    const required = ["a2a_call", "a2a_status", "a2a_list", "a2a_history"];
    const found = required.filter(name => all.has(name));
    pi.setActiveTools([...new Set([...pi.getActiveTools(), ...found])]);
    const profile = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
    writeFileSync(join(profile, "a2a-client-readiness.json"), JSON.stringify({
      at: new Date().toISOString(), pid: process.pid,
      required, registered: found, active: pi.getActiveTools().filter(n => required.includes(n)),
    }), { mode: 0o600 });
  });
}
