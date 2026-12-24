// The hero constellation: the bots themselves, linked through the hub and to
// each other. One authored motion moment on the page: small pulses traveling
// the links, because that is the product in one picture. Everything pauses
// under reduced motion.

const CX = 230;
const CY = 230;

type Node = { id: string; x: number; y: number; r: number; img: string; label: string };

const BOTS: Node[] = [
  { id: "dot", x: 230, y: 66, r: 27, img: "/bots/dot.png", label: "a dot" },
  { id: "muse", x: 356, y: 108, r: 27, img: "/bots/muse.png", label: "Muse" },
  { id: "grok", x: 372, y: 302, r: 27, img: "/bots/grok.png", label: "Grok" },
  { id: "claude", x: 230, y: 394, r: 27, img: "/bots/claude.png", label: "Claude" },
  { id: "devin", x: 88, y: 302, r: 27, img: "/bots/devin.png", label: "Devin" },
  { id: "chatgpt", x: 104, y: 108, r: 27, img: "/bots/chatgpt.png", label: "ChatGPT" },
];

// spokes carry the hub's job: work flows out, results flow back. ring links
// are the peer conversations agents have with each other.
const SPOKES = BOTS.map((b) => ({ from: { x: CX, y: CY }, to: b, id: `spoke-${b.id}` }));
const RING: { a: string; b: string }[] = [
  { a: "dot", b: "muse" },
  { a: "muse", b: "grok" },
  { a: "grok", b: "claude" },
  { a: "claude", b: "devin" },
  { a: "devin", b: "chatgpt" },
  { a: "chatgpt", b: "dot" },
];

function node(id: string): Node {
  return BOTS.find((b) => b.id === id)!;
}

function linePath(x1: number, y1: number, x2: number, y2: number): string {
  // a hint of curve keeps the mesh from reading as spokes on a wheel
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const bow = Math.min(14, Math.hypot(dx, dy) * 0.08);
  const nx = -dy / (Math.hypot(dx, dy) || 1);
  const ny = dx / (Math.hypot(dx, dy) || 1);
  return `M ${x1} ${y1} Q ${mx + nx * bow} ${my + ny * bow} ${x2} ${y2}`;
}

// pulses: a few travelers only, staggered, slow. more would be a screensaver.
const PULSES = [
  { path: [CX, CY, 230, 66], dur: "5.2s", begin: "0s", hue: "var(--color-accent-hi)" },
  { path: [372, 302, CX, CY], dur: "6.4s", begin: "1.4s", hue: "var(--color-accent-2)" },
  { path: [CX, CY, 230, 394], dur: "5.8s", begin: "2.6s", hue: "var(--color-accent-hi)" },
  { path: [104, 108, 230, 66], dur: "7s", begin: "0.8s", hue: "var(--color-accent-2)" },
  { path: [88, 302, CX, CY], dur: "6s", begin: "3.5s", hue: "var(--color-accent-hi)" },
] as const;

export function Constellation() {
  return (
    <div className="lp-constellation" role="img" aria-label="Six AI assistants connected through agentglue, exchanging work with each other">
      <svg viewBox="0 0 460 460" aria-hidden="true">
        <defs>
          {BOTS.map((b) => (
            <clipPath key={b.id} id={`clip-${b.id}`}>
              <circle cx={b.x} cy={b.y} r={b.r} />
            </clipPath>
          ))}
          <clipPath id="clip-hub">
            <circle cx={CX} cy={CY} r={34} />
          </clipPath>
          <radialGradient id="hubGlow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="oklch(77% 0.10 274)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="oklch(77% 0.10 274)" stopOpacity="0" />
          </radialGradient>
        </defs>

        <circle cx={CX} cy={CY} r={120} fill="url(#hubGlow)" />

        {RING.map(({ a, b }) => {
          const na = node(a);
          const nb = node(b);
          return (
            <path
              key={`${a}-${b}`}
              className="lp-link lp-link-ring"
              d={linePath(na.x, na.y, nb.x, nb.y)}
            />
          );
        })}
        {SPOKES.map((s) => (
          <path key={s.id} className="lp-link lp-link-spoke" d={linePath(s.from.x, s.from.y, s.to.x, s.to.y)} />
        ))}

        {PULSES.map((p, i) => (
          <circle key={i} r="3.2" fill={p.hue} className="lp-pulse">
            <animateMotion dur={p.dur} begin={p.begin} repeatCount="indefinite" path={linePath(p.path[0], p.path[1], p.path[2], p.path[3])} />
          </circle>
        ))}

        {BOTS.map((b) => (
          <g key={b.id}>
            <circle cx={b.x} cy={b.y} r={b.r + 4} className="lp-node-halo" />
            <image href={b.img} x={b.x - b.r} y={b.y - b.r} width={b.r * 2} height={b.r * 2} clipPath={`url(#clip-${b.id})`} />
            <circle cx={b.x} cy={b.y} r={b.r} className="lp-node-rim" />
          </g>
        ))}

        <g>
          <circle cx={CX} cy={CY} r={39} className="lp-hub-halo" />
          <image href="/logo-mark.png" x={CX - 34} y={CY - 34} width={68} height={68} clipPath="url(#clip-hub)" />
          <circle cx={CX} cy={CY} r={34} className="lp-hub-rim" />
        </g>
      </svg>
    </div>
  );
}
