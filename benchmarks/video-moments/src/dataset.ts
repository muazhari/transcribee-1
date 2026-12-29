import sharp from "sharp";

export type FrameCategory =
  | "important_slide"
  | "important_small_edit"
  | "important_code_or_ui"
  | "important_color_change"
  | "important_whiteboard"
  | "noise_static"
  | "noise_pip_webcam"
  | "noise_notification"
  | "noise_cursor"
  | "noise_transition"
  | "noise_blank_loading"
  | "noise_desktop_flash"
  | "noise_revisited_duplicate"
  | "noise_talking_head";

export interface BenchmarkFrame {
  id: string;
  scenario: string;
  timestampMs: number;
  shouldCapture: boolean;
  category: FrameCategory;
  description: string;
  transcriptCue?: string;
  width: number;
  height: number;
  /** Raw RGBA buffer at 640x360 for fast rule-based processing */
  rgba: Uint8ClampedArray;
  /** PNG bytes for feeding into vision models / saving samples */
  png: Buffer;
}

const W = 640;
const H = 360;

interface FrameSpec {
  id: string;
  scenario: string;
  timestampMs: number;
  shouldCapture: boolean;
  category: FrameCategory;
  description: string;
  transcriptCue?: string;
  svg: string;
  blurSigma?: number;
}

function pipOverlay(pose: "center" | "left" | "right" | "smile"): string {
  const dx = pose === "left" ? -8 : pose === "right" ? 9 : 0;
  const mouth =
    pose === "smile"
      ? `<path d="M ${564 + dx} 302 Q ${572 + dx} 312 ${580 + dx} 302" stroke="#5a3222" stroke-width="2.5" fill="none"/>`
      : `<line x1="${565 + dx}" y1="304" x2="${579 + dx}" y2="304" stroke="#5a3222" stroke-width="2.5"/>`;
  return `
    <g>
      <rect x="516" y="256" width="112" height="92" rx="8" fill="#1e293b" stroke="#475569" stroke-width="2"/>
      <rect x="520" y="260" width="104" height="84" rx="6" fill="#334155"/>
      <!-- shoulders -->
      <ellipse cx="${572 + dx}" cy="348" rx="34" ry="24" fill="#2563eb"/>
      <!-- head -->
      <circle cx="${572 + dx}" cy="296" r="20" fill="#f1c27d"/>
      <path d="M ${552 + dx} 292 Q ${572 + dx} 266 ${592 + dx} 292" fill="#1f2937"/>
      <circle cx="${565 + dx}" cy="294" r="2.2" fill="#111827"/>
      <circle cx="${579 + dx}" cy="294" r="2.2" fill="#111827"/>
      ${mouth}
      <text x="524" y="340" font-family="sans-serif" font-size="9" fill="#e2e8f0">Speaker</text>
    </g>
  `;
}

function notificationToast(text = "Slack: New message from Alex"): string {
  return `
    <g>
      <rect x="380" y="16" width="244" height="54" rx="10" fill="#0f172a" fill-opacity="0.95" stroke="#38bdf8" stroke-width="2"/>
      <circle cx="404" cy="43" r="12" fill="#38bdf8"/>
      <text x="424" y="39" font-family="sans-serif" font-size="12" font-weight="bold" fill="#f8fafc">${text}</text>
      <text x="424" y="55" font-family="sans-serif" font-size="10" fill="#94a3b8">Just now • Click to reply</text>
    </g>
  `;
}

function cursorSvg(x: number, y: number): string {
  return `<polygon points="${x},${y} ${x},${y + 18} ${x + 5},${y + 14} ${x + 11},${y + 14}" fill="#0f172a" stroke="#ffffff" stroke-width="1.5"/>`;
}

function slide1Svg(extra = ""): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="#f8fafc"/>
    <rect x="0" y="0" width="${W}" height="14" fill="#2563eb"/>
    <rect x="44" y="54" width="110" height="24" rx="12" fill="#dbeafe"/>
    <text x="60" y="70" font-family="sans-serif" font-size="12" font-weight="bold" fill="#1d4ed8">Q4 REVIEW</text>
    <text x="44" y="138" font-family="sans-serif" font-size="34" font-weight="bold" fill="#0f172a">Product Architecture</text>
    <text x="44" y="178" font-family="sans-serif" font-size="34" font-weight="bold" fill="#2563eb">&amp; Real-Time Pipeline</text>
    <line x1="44" y1="204" x2="260" y2="204" stroke="#cbd5e1" stroke-width="3"/>
    <text x="44" y="236" font-family="sans-serif" font-size="16" fill="#475569">Local-first transcription, diarization &amp; multimodal AI</text>
    <text x="44" y="286" font-family="sans-serif" font-size="13" fill="#64748b">Engineering Team • December 2026</text>
    ${extra}
  </svg>`;
}

function slide2ArchitectureSvg(withNewBullet = false, extra = ""): string {
  const newBullet = withNewBullet
    ? `
      <rect x="44" y="266" width="440" height="44" rx="6" fill="#fef3c7" stroke="#f59e0b" stroke-width="2"/>
      <text x="58" y="286" font-family="sans-serif" font-size="13" font-weight="bold" fill="#92400e">NEW: Embedded ONNX Vision Gate</text>
      <text x="58" y="302" font-family="sans-serif" font-size="11" fill="#78350f">Filters duplicate slides &amp; noise before saving to IndexedDB</text>
    `
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="#ffffff"/>
    <rect x="0" y="0" width="${W}" height="50" fill="#0f172a"/>
    <text x="28" y="32" font-family="sans-serif" font-size="20" font-weight="bold" fill="#f8fafc">System Architecture Overview</text>
    <!-- Boxes -->
    <rect x="44" y="88" width="140" height="72" rx="8" fill="#eff6ff" stroke="#3b82f6" stroke-width="2.5"/>
    <text x="66" y="118" font-family="sans-serif" font-size="14" font-weight="bold" fill="#1e3a8a">Audio/Video</text>
    <text x="66" y="138" font-family="sans-serif" font-size="11" fill="#3b82f6">16kHz PCM + WebM</text>

    <line x1="184" y1="124" x2="236" y2="124" stroke="#475569" stroke-width="2.5"/>
    <polygon points="236,118 248,124 236,130" fill="#475569"/>

    <rect x="248" y="88" width="148" height="72" rx="8" fill="#ecfdf5" stroke="#10b981" stroke-width="2.5"/>
    <text x="268" y="118" font-family="sans-serif" font-size="14" font-weight="bold" fill="#065f46">Soniox STT WS</text>
    <text x="268" y="138" font-family="sans-serif" font-size="11" fill="#059669">Live Diarization</text>

    <line x1="396" y1="124" x2="448" y2="124" stroke="#475569" stroke-width="2.5"/>
    <polygon points="448,118 460,124 448,130" fill="#475569"/>

    <rect x="460" y="88" width="136" height="72" rx="8" fill="#faf5ff" stroke="#8b5cf6" stroke-width="2.5"/>
    <text x="480" y="118" font-family="sans-serif" font-size="14" font-weight="bold" fill="#4c1d95">Gemini Chat</text>
    <text x="480" y="138" font-family="sans-serif" font-size="11" fill="#7c3aed">SRT + Keyframes</text>

    <!-- Lower bullets -->
    <text x="44" y="200" font-family="sans-serif" font-size="15" font-weight="bold" fill="#0f172a">Key Design Properties:</text>
    <text x="54" y="224" font-family="sans-serif" font-size="13" fill="#334155">• Zero backend server — all media stays local in IndexedDB</text>
    <text x="54" y="246" font-family="sans-serif" font-size="13" fill="#334155">• 258 tokens per video frame in multimodal Gemini prompts</text>
    ${newBullet}
    ${extra}
  </svg>`;
}

function slide2DissolveSvg(): string {
  // Blurry 50/50 dissolve transition between slide 1 and slide 2
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="#eef2f6"/>
    <g opacity="0.45">
      <text x="44" y="138" font-family="sans-serif" font-size="34" font-weight="bold" fill="#0f172a">Product Architecture</text>
      <text x="44" y="178" font-family="sans-serif" font-size="34" font-weight="bold" fill="#2563eb">&amp; Real-Time Pipeline</text>
    </g>
    <g opacity="0.45">
      <rect x="0" y="0" width="${W}" height="50" fill="#0f172a"/>
      <rect x="44" y="88" width="140" height="72" rx="8" fill="#eff6ff" stroke="#3b82f6" stroke-width="2.5"/>
      <rect x="248" y="88" width="148" height="72" rx="8" fill="#ecfdf5" stroke="#10b981" stroke-width="2.5"/>
    </g>
  </svg>`;
}

function slide3ChartSvg(extra = ""): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="#ffffff"/>
    <rect x="0" y="0" width="${W}" height="48" fill="#1e293b"/>
    <text x="28" y="31" font-family="sans-serif" font-size="19" font-weight="bold" fill="#ffffff">Quarterly Revenue &amp; Latency Metrics</text>
    <!-- Bar Chart -->
    <line x1="60" y1="280" x2="360" y2="280" stroke="#94a3b8" stroke-width="2"/>
    <line x1="60" y1="90" x2="60" y2="280" stroke="#94a3b8" stroke-width="2"/>
    <rect x="90" y="210" width="44" height="70" fill="#3b82f6"/>
    <rect x="160" y="170" width="44" height="110" fill="#2563eb"/>
    <rect x="230" y="135" width="44" height="145" fill="#1d4ed8"/>
    <rect x="300" y="102" width="44" height="178" fill="#10b981"/>
    <text x="100" y="298" font-family="sans-serif" font-size="12" fill="#475569">Q1</text>
    <text x="170" y="298" font-family="sans-serif" font-size="12" fill="#475569">Q2</text>
    <text x="240" y="298" font-family="sans-serif" font-size="12" fill="#475569">Q3</text>
    <text x="310" y="298" font-family="sans-serif" font-size="12" fill="#475569">Q4</text>
    <!-- Summary KPI table -->
    <rect x="396" y="96" width="212" height="184" rx="8" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.5"/>
    <text x="414" y="124" font-family="sans-serif" font-size="14" font-weight="bold" fill="#0f172a">Key Metrics</text>
    <text x="414" y="156" font-family="sans-serif" font-size="13" fill="#334155">ARR Growth: +64%</text>
    <text x="414" y="186" font-family="sans-serif" font-size="13" fill="#334155">P95 Latency: 42 ms</text>
    <text x="414" y="216" font-family="sans-serif" font-size="13" fill="#334155">Retention: 94.2%</text>
    <text x="414" y="246" font-family="sans-serif" font-size="13" fill="#059669" font-weight="bold">Target Exceeded</text>
    ${extra}
  </svg>`;
}

function desktopWallpaperSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#0ea5e9"/>
        <stop offset="100%" stop-color="#6366f1"/>
      </linearGradient>
    </defs>
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <circle cx="520" cy="90" r="80" fill="#ffffff" fill-opacity="0.12"/>
    <rect x="0" y="328" width="${W}" height="32" fill="#0f172a" fill-opacity="0.75"/>
    <rect x="240" y="334" width="160" height="20" rx="4" fill="#334155"/>
  </svg>`;
}

function loadingScreenSvg(dark = true): string {
  const bg = dark ? "#0f172a" : "#ffffff";
  const fg = dark ? "#94a3b8" : "#64748b";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="${bg}"/>
    <circle cx="320" cy="164" r="22" fill="none" stroke="${fg}" stroke-width="4" stroke-dasharray="90 45"/>
    <text x="272" y="214" font-family="sans-serif" font-size="14" fill="${fg}">Loading...</text>
  </svg>`;
}

function codeEditorSvg(
  mode: "initial" | "minor_scroll" | "error_panel" | "pass_panel",
  extra = "",
): string {
  const offsetY = mode === "minor_scroll" ? -12 : 0;
  const terminal =
    mode === "error_panel" || mode === "pass_panel"
      ? `
        <rect x="110" y="230" width="530" height="130" fill="#0b1120"/>
        <line x1="110" y1="230" x2="640" y2="230" stroke="#334155" stroke-width="2"/>
        <text x="124" y="252" font-family="monospace" font-size="11" fill="#94a3b8">TERMINAL — bun test test/unit.test.ts</text>
        ${
          mode === "error_panel"
            ? `
              <rect x="124" y="264" width="480" height="74" rx="4" fill="#7f1d1d" fill-opacity="0.55" stroke="#ef4444" stroke-width="1.5"/>
              <text x="136" y="284" font-family="monospace" font-size="12" font-weight="bold" fill="#fca5a5">FAIL  computeFrameDiff &gt; ignores PiP noise</text>
              <text x="136" y="304" font-family="monospace" font-size="11" fill="#fecaca">Expected: false   Received: true (diff=18.4 &gt;= 12)</text>
              <text x="136" y="324" font-family="monospace" font-size="11" fill="#f87171">at src/lib/services/videoCapture.ts:724</text>
            `
            : `
              <rect x="124" y="264" width="480" height="74" rx="4" fill="#14532d" fill-opacity="0.55" stroke="#22c55e" stroke-width="1.5"/>
              <text x="136" y="284" font-family="monospace" font-size="12" font-weight="bold" fill="#86efac">PASS  computeFrameDiff &gt; ignores PiP noise</text>
              <text x="136" y="304" font-family="monospace" font-size="11" fill="#bbf7d0">All 42 unit tests passed in 118ms (0 failures)</text>
              <text x="136" y="324" font-family="monospace" font-size="11" fill="#4ade80">Ready for deployment</text>
            `
        }
      `
      : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="#1e1e2e"/>
    <!-- Sidebar -->
    <rect x="0" y="0" width="110" height="${H}" fill="#181825"/>
    <text x="12" y="28" font-family="monospace" font-size="11" fill="#89b4fa">EXPLORER</text>
    <text x="16" y="54" font-family="monospace" font-size="10" fill="#cdd6f4">videoCapture.ts</text>
    <text x="16" y="74" font-family="monospace" font-size="10" fill="#6c7086">audioCapture.ts</text>
    <text x="16" y="94" font-family="monospace" font-size="10" fill="#6c7086">gemini.ts</text>
    <!-- Top bar -->
    <rect x="110" y="0" width="530" height="30" fill="#11111b"/>
    <text x="126" y="20" font-family="monospace" font-size="11" fill="#cdd6f4">src/lib/services/videoCapture.ts</text>
    <!-- Code lines -->
    <g transform="translate(0, ${offsetY})">
      <text x="126" y="58" font-family="monospace" font-size="12" fill="#cba6f7">export function <tspan fill="#89b4fa">evaluateFrameMoment</tspan>(frame: RGBA) {</text>
      <text x="142" y="80" font-family="monospace" font-size="12" fill="#cdd6f4">const tileDiff = <tspan fill="#a6e3a1">computeTileDiff</tspan>(prev, frame);</text>
      <text x="142" y="102" font-family="monospace" font-size="12" fill="#cdd6f4">const stable = <tspan fill="#a6e3a1">isSceneSettled</tspan>(recentFrames);</text>
      <text x="142" y="124" font-family="monospace" font-size="12" fill="#f9e2af">if (!stable || tileDiff &lt; THRESHOLD) return false;</text>
      <text x="142" y="146" font-family="monospace" font-size="12" fill="#cdd6f4">const emb = await <tspan fill="#89dceb">embedFrame</tspan>(frame);</text>
      <text x="142" y="168" font-family="monospace" font-size="12" fill="#cdd6f4">return <tspan fill="#a6e3a1">isNovelImportantMoment</tspan>(emb, history);</text>
      <text x="126" y="190" font-family="monospace" font-size="12" fill="#cba6f7">}</text>
    </g>
    ${terminal}
    ${extra}
  </svg>`;
}

function browserDashboardSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="#f1f5f9"/>
    <rect x="0" y="0" width="${W}" height="36" fill="#e2e8f0"/>
    <rect x="80" y="8" width="380" height="20" rx="10" fill="#ffffff"/>
    <text x="96" y="22" font-family="sans-serif" font-size="11" fill="#475569">https://localhost:3000/analytics-dashboard</text>
    <!-- Cards -->
    <rect x="24" y="54" width="180" height="84" rx="8" fill="#ffffff" stroke="#cbd5e1"/>
    <text x="40" y="80" font-family="sans-serif" font-size="12" fill="#64748b">Active Users</text>
    <text x="40" y="116" font-family="sans-serif" font-size="26" font-weight="bold" fill="#0f172a">14,820</text>
    <rect x="224" y="54" width="180" height="84" rx="8" fill="#ffffff" stroke="#cbd5e1"/>
    <text x="240" y="80" font-family="sans-serif" font-size="12" fill="#64748b">Avg Session</text>
    <text x="240" y="116" font-family="sans-serif" font-size="26" font-weight="bold" fill="#2563eb">28m 14s</text>
    <rect x="424" y="54" width="192" height="84" rx="8" fill="#ffffff" stroke="#cbd5e1"/>
    <text x="440" y="80" font-family="sans-serif" font-size="12" fill="#64748b">Accuracy (F1)</text>
    <text x="440" y="116" font-family="sans-serif" font-size="26" font-weight="bold" fill="#059669">91.4%</text>
    <!-- Line chart -->
    <rect x="24" y="156" width="592" height="184" rx="8" fill="#ffffff" stroke="#cbd5e1"/>
    <text x="40" y="182" font-family="sans-serif" font-size="14" font-weight="bold" fill="#0f172a">Realtime Throughput</text>
    <polyline points="48,300 120,275 195,282 270,240 345,250 420,210 495,198 585,180" fill="none" stroke="#2563eb" stroke-width="3.5"/>
  </svg>`;
}

function talkingHeadGridSvg(shift = 0): string {
  const people = [
    { x: 20, y: 20, shirt: "#2563eb", skin: "#f1c27d", name: "Alice" },
    { x: 330, y: 20, shirt: "#059669", skin: "#c68642", name: "Bob" },
    { x: 20, y: 190, shirt: "#7c3aed", skin: "#e0ac69", name: "Carol" },
    { x: 330, y: 190, shirt: "#dc2626", skin: "#8d5524", name: "Dave" },
  ];
  const tiles = people
    .map(
      (p, i) => `
    <g>
      <rect x="${p.x}" y="${p.y}" width="290" height="154" rx="10" fill="#1e293b" stroke="#334155" stroke-width="2"/>
      <ellipse cx="${p.x + 145 + (i % 2 === 0 ? shift : -shift)}" cy="${p.y + 152}" rx="56" ry="38" fill="${p.shirt}"/>
      <circle cx="${p.x + 145 + (i % 2 === 0 ? shift : -shift)}" cy="${p.y + 78}" r="32" fill="${p.skin}"/>
      <circle cx="${p.x + 134 + (i % 2 === 0 ? shift : -shift)}" cy="${p.y + 74}" r="3.5" fill="#111827"/>
      <circle cx="${p.x + 156 + (i % 2 === 0 ? shift : -shift)}" cy="${p.y + 74}" r="3.5" fill="#111827"/>
      <rect x="${p.x + 10}" y="${p.y + 124}" width="64" height="20" rx="4" fill="#0f172a" fill-opacity="0.7"/>
      <text x="${p.x + 20}" y="${p.y + 138}" font-family="sans-serif" font-size="11" fill="#f8fafc">${p.name}</text>
    </g>`,
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="#0f172a"/>
    ${tiles}
  </svg>`;
}

function kpiTableSvg(extra = ""): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="#ffffff"/>
    <text x="32" y="42" font-family="sans-serif" font-size="22" font-weight="bold" fill="#0f172a">2026 Budget &amp; Model Cost Comparison</text>
    <rect x="32" y="64" width="576" height="36" fill="#1e293b"/>
    <text x="48" y="87" font-family="sans-serif" font-size="13" font-weight="bold" fill="#ffffff">Strategy</text>
    <text x="240" y="87" font-family="sans-serif" font-size="13" font-weight="bold" fill="#ffffff">Frames / Hr</text>
    <text x="380" y="87" font-family="sans-serif" font-size="13" font-weight="bold" fill="#ffffff">Tokens / Hr</text>
    <text x="510" y="87" font-family="sans-serif" font-size="13" font-weight="bold" fill="#ffffff">Noise %</text>
    <rect x="32" y="100" width="576" height="44" fill="#f8fafc" stroke="#e2e8f0"/>
    <text x="48" y="127" font-family="sans-serif" font-size="13" fill="#0f172a">16x9 Luma Diff</text>
    <text x="240" y="127" font-family="sans-serif" font-size="13" fill="#dc2626">145</text>
    <text x="380" y="127" font-family="sans-serif" font-size="13" fill="#dc2626">37,410</text>
    <text x="510" y="127" font-family="sans-serif" font-size="13" fill="#dc2626">62%</text>
    <rect x="32" y="144" width="576" height="44" fill="#ffffff" stroke="#e2e8f0"/>
    <text x="48" y="171" font-family="sans-serif" font-size="13" fill="#0f172a">Tile + Settle + dHash</text>
    <text x="240" y="171" font-family="sans-serif" font-size="13" fill="#d97706">58</text>
    <text x="380" y="171" font-family="sans-serif" font-size="13" fill="#d97706">14,964</text>
    <text x="510" y="171" font-family="sans-serif" font-size="13" fill="#d97706">19%</text>
    <rect x="32" y="188" width="576" height="44" fill="#ecfdf5" stroke="#a7f3d0"/>
    <text x="48" y="215" font-family="sans-serif" font-size="13" font-weight="bold" fill="#065f46">Hybrid Rule + ONNX</text>
    <text x="240" y="215" font-family="sans-serif" font-size="13" font-weight="bold" fill="#065f46">38</text>
    <text x="380" y="215" font-family="sans-serif" font-size="13" font-weight="bold" fill="#065f46">9,804</text>
    <text x="510" y="215" font-family="sans-serif" font-size="13" font-weight="bold" fill="#065f46">4%</text>
    ${extra}
  </svg>`;
}

function whiteboardSvg(withEquation = false): string {
  const eq = withEquation
    ? `
      <rect x="360" y="210" width="224" height="84" rx="10" fill="none" stroke="#dc2626" stroke-width="3" stroke-dasharray="8 4"/>
      <text x="380" y="246" font-family="serif" font-size="22" font-weight="bold" fill="#dc2626">S = cos(e_t, e_prev)</text>
      <text x="380" y="274" font-family="sans-serif" font-size="13" fill="#b91c1c">Capture if S &lt; 0.88</text>
    `
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="#fafafa"/>
    <rect x="14" y="14" width="612" height="332" rx="6" fill="#ffffff" stroke="#cbd5e1" stroke-width="4"/>
    <text x="40" y="56" font-family="sans-serif" font-size="20" font-weight="bold" fill="#1e293b">Whiteboard: Scene Change Detection</text>
    <circle cx="130" cy="150" r="46" fill="none" stroke="#2563eb" stroke-width="3.5"/>
    <text x="98" y="154" font-family="sans-serif" font-size="14" fill="#1d4ed8">Frame t</text>
    <line x1="178" y1="150" x2="270" y2="150" stroke="#0f172a" stroke-width="3"/>
    <polygon points="270,143 284,150 270,157" fill="#0f172a"/>
    <rect x="288" y="110" width="150" height="80" rx="10" fill="none" stroke="#059669" stroke-width="3.5"/>
    <text x="310" y="146" font-family="sans-serif" font-size="14" fill="#047857">Rule Gate +</text>
    <text x="310" y="168" font-family="sans-serif" font-size="14" fill="#047857">ONNX Embed</text>
    <text x="40" y="256" font-family="sans-serif" font-size="15" fill="#334155">1. Settle check (skip blur)</text>
    <text x="40" y="284" font-family="sans-serif" font-size="15" fill="#334155">2. Semantic novelty check</text>
    ${eq}
  </svg>`;
}

function buildSpecs(): FrameSpec[] {
  const specs: FrameSpec[] = [];

  // -------------------------------------------------------------------------
  // Scenario A: Slide Deck Presentation with Real-World Distractions (22 frames)
  // -------------------------------------------------------------------------
  const A = "A_slides_presentation";
  specs.push(
    {
      id: "A01",
      scenario: A,
      timestampMs: 0,
      shouldCapture: true,
      category: "important_slide",
      description: "Slide 1: Title Slide",
      transcriptCue: "Welcome everyone to our Q4 architecture review.",
      svg: slide1Svg(pipOverlay("center")),
    },
    {
      id: "A02",
      scenario: A,
      timestampMs: 3000,
      shouldCapture: false,
      category: "noise_static",
      description: "Slide 1 static (3s)",
      svg: slide1Svg(pipOverlay("center")),
    },
    {
      id: "A03",
      scenario: A,
      timestampMs: 6000,
      shouldCapture: false,
      category: "noise_pip_webcam",
      description: "Slide 1 + PiP speaker moves head left",
      svg: slide1Svg(pipOverlay("left")),
    },
    {
      id: "A04",
      scenario: A,
      timestampMs: 12000,
      shouldCapture: false,
      category: "noise_notification",
      description: "Slide 1 + Slack notification popup in top-right",
      svg: slide1Svg(pipOverlay("center") + notificationToast()),
    },
    {
      id: "A05",
      scenario: A,
      timestampMs: 15000,
      shouldCapture: false,
      category: "noise_pip_webcam",
      description: "Slide 1 + PiP speaker smiles/shifts right",
      svg: slide1Svg(pipOverlay("right")),
    },
    {
      id: "A06",
      scenario: A,
      timestampMs: 18000,
      shouldCapture: false,
      category: "noise_transition",
      description: "Mid-transition blurry dissolve Slide 1 -> Slide 2",
      svg: slide2DissolveSvg(),
      blurSigma: 3.5,
    },
    {
      id: "A07",
      scenario: A,
      timestampMs: 21000,
      shouldCapture: true,
      category: "important_slide",
      description: "Slide 2: System Architecture Diagram",
      transcriptCue: "Let's look at the next slide showing the system architecture.",
      svg: slide2ArchitectureSvg(false, pipOverlay("center")),
    },
    // 33 seconds of static Slide 2 to test 30s heartbeat false positive!
    ...[24000, 27000, 30000, 33000, 36000, 39000, 42000, 45000, 48000, 51000, 54000].map(
      (ts, idx): FrameSpec => ({
        id: `A${String(8 + idx).padStart(2, "0")}`,
        scenario: A,
        timestampMs: ts,
        shouldCapture: false,
        category: "noise_static",
        description: `Slide 2 unchanged (${(ts - 21000) / 1000}s elapsed)`,
        svg: slide2ArchitectureSvg(false, pipOverlay("center")),
      }),
    ),
    {
      id: "A19",
      scenario: A,
      timestampMs: 57000,
      shouldCapture: true,
      category: "important_small_edit",
      description: "Slide 2 + localized highlight box added at bottom",
      transcriptCue: "Notice this new box we added for the embedded ONNX gate.",
      svg: slide2ArchitectureSvg(true, pipOverlay("center")),
    },
    {
      id: "A20",
      scenario: A,
      timestampMs: 60000,
      shouldCapture: false,
      category: "noise_desktop_flash",
      description: "Accidental alt-tab flash to empty desktop wallpaper",
      svg: desktopWallpaperSvg(),
    },
    {
      id: "A21",
      scenario: A,
      timestampMs: 63000,
      shouldCapture: true,
      category: "important_slide",
      description: "Slide 3: Quarterly Revenue & Latency Chart",
      transcriptCue: "Here is the revenue and latency chart for Q4.",
      svg: slide3ChartSvg(pipOverlay("center") + cursorSvg(140, 180)),
    },
    {
      id: "A22",
      scenario: A,
      timestampMs: 69000,
      shouldCapture: false,
      category: "noise_cursor",
      description: "Slide 3 + mouse cursor moved slightly",
      svg: slide3ChartSvg(pipOverlay("smile") + cursorSvg(430, 200)),
    },
    {
      id: "A23",
      scenario: A,
      timestampMs: 75000,
      shouldCapture: false,
      category: "noise_revisited_duplicate",
      description: "Speaker briefly clicks back to Slide 2 (already captured)",
      svg: slide2ArchitectureSvg(true, pipOverlay("center")),
    },
    {
      id: "A24",
      scenario: A,
      timestampMs: 81000,
      shouldCapture: false,
      category: "noise_blank_loading",
      description: "Dark loading spinner before demo",
      svg: loadingScreenSvg(true),
    },
  );

  // -------------------------------------------------------------------------
  // Scenario B: Live Coding & Debugging Demo (9 frames)
  // -------------------------------------------------------------------------
  const B = "B_live_coding";
  specs.push(
    {
      id: "B01",
      scenario: B,
      timestampMs: 0,
      shouldCapture: true,
      category: "important_code_or_ui",
      description: "VS Code editor initial view",
      transcriptCue: "Let me show you the code in videoCapture.ts.",
      svg: codeEditorSvg("initial", pipOverlay("center")),
    },
    {
      id: "B02",
      scenario: B,
      timestampMs: 3000,
      shouldCapture: false,
      category: "noise_cursor",
      description: "Minor 12px editor scroll",
      svg: codeEditorSvg("minor_scroll", pipOverlay("center")),
    },
    {
      id: "B03",
      scenario: B,
      timestampMs: 9000,
      shouldCapture: true,
      category: "important_code_or_ui",
      description: "Terminal opens showing red FAIL stack trace",
      transcriptCue: "Look at this test failure in the terminal.",
      svg: codeEditorSvg("error_panel", pipOverlay("center")),
    },
    {
      id: "B04",
      scenario: B,
      timestampMs: 15000,
      shouldCapture: false,
      category: "noise_pip_webcam",
      description: "Same error terminal + PiP speaker moves",
      svg: codeEditorSvg("error_panel", pipOverlay("left")),
    },
    {
      id: "B05",
      scenario: B,
      timestampMs: 21000,
      shouldCapture: true,
      category: "important_color_change",
      description: "Terminal switches from red FAIL to green PASS (similar luma)",
      transcriptCue: "Now all 42 unit tests pass.",
      svg: codeEditorSvg("pass_panel", pipOverlay("center")),
    },
    {
      id: "B06",
      scenario: B,
      timestampMs: 27000,
      shouldCapture: false,
      category: "noise_blank_loading",
      description: "White browser loading spinner",
      svg: loadingScreenSvg(false),
    },
    {
      id: "B07",
      scenario: B,
      timestampMs: 33000,
      shouldCapture: true,
      category: "important_code_or_ui",
      description: "Analytics dashboard loaded in browser",
      transcriptCue: "As you can see on the dashboard, accuracy hit 91 percent.",
      svg: browserDashboardSvg(),
    },
    {
      id: "B08",
      scenario: B,
      timestampMs: 39000,
      shouldCapture: false,
      category: "noise_notification",
      description: "Dashboard + Slack notification popup",
      svg: browserDashboardSvg().replace("</svg>", `${notificationToast("Calendar: Standup in 5m")}</svg>`),
    },
  );

  // -------------------------------------------------------------------------
  // Scenario C: Video Call (Talking Heads) + Shared KPI Table & Whiteboard (8 frames)
  // -------------------------------------------------------------------------
  const C = "C_call_and_whiteboard";
  specs.push(
    {
      id: "C01",
      scenario: C,
      timestampMs: 0,
      shouldCapture: false,
      category: "noise_talking_head",
      description: "4-person video call grid (no shared content)",
      svg: talkingHeadGridSvg(0),
    },
    {
      id: "C02",
      scenario: C,
      timestampMs: 6000,
      shouldCapture: false,
      category: "noise_talking_head",
      description: "4-person video call grid (people nodding/shifting)",
      svg: talkingHeadGridSvg(12),
    },
    {
      id: "C03",
      scenario: C,
      timestampMs: 12000,
      shouldCapture: true,
      category: "important_slide",
      description: "Screen share starts: Budget & Model Cost Table",
      transcriptCue: "Let me share this cost comparison table.",
      svg: kpiTableSvg(pipOverlay("center")),
    },
    {
      id: "C04",
      scenario: C,
      timestampMs: 18000,
      shouldCapture: false,
      category: "noise_pip_webcam",
      description: "Same KPI table + PiP shifts",
      svg: kpiTableSvg(pipOverlay("right")),
    },
    {
      id: "C05",
      scenario: C,
      timestampMs: 24000,
      shouldCapture: false,
      category: "noise_talking_head",
      description: "Screen share stops -> back to talking-head call",
      svg: talkingHeadGridSvg(-8),
    },
    {
      id: "C06",
      scenario: C,
      timestampMs: 30000,
      shouldCapture: true,
      category: "important_whiteboard",
      description: "Whiteboard diagram shared",
      transcriptCue: "Let's sketch the scene change pipeline on the whiteboard.",
      svg: whiteboardSvg(false),
    },
    {
      id: "C07",
      scenario: C,
      timestampMs: 36000,
      shouldCapture: false,
      category: "noise_static",
      description: "Whiteboard unchanged",
      svg: whiteboardSvg(false),
    },
    {
      id: "C08",
      scenario: C,
      timestampMs: 42000,
      shouldCapture: true,
      category: "important_whiteboard",
      description: "Whiteboard updated with cosine formula in red box",
      transcriptCue: "Here is the exact cosine similarity threshold equation.",
      svg: whiteboardSvg(true),
    },
  );

  return specs;
}

export async function generateBenchmarkDataset(): Promise<BenchmarkFrame[]> {
  const specs = buildSpecs();
  const frames: BenchmarkFrame[] = [];

  for (const spec of specs) {
    let pipeline = sharp(Buffer.from(spec.svg)).resize(W, H);
    if (spec.blurSigma && spec.blurSigma > 0) {
      pipeline = pipeline.blur(spec.blurSigma);
    }
    const png = await pipeline.clone().png().toBuffer();
    const raw = await pipeline.ensureAlpha().raw().toBuffer();
    frames.push({
      id: spec.id,
      scenario: spec.scenario,
      timestampMs: spec.timestampMs,
      shouldCapture: spec.shouldCapture,
      category: spec.category,
      description: spec.description,
      transcriptCue: spec.transcriptCue,
      width: W,
      height: H,
      rgba: new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength),
      png,
    });
  }

  return frames;
}
