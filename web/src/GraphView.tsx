import { forceCollide, forceRadial } from "d3-force";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import ForceGraph2D, { type ForceGraphMethods } from "react-force-graph-2d";
import { ThinkingOrb } from "thinking-orbs";
import { api } from "./api";
import { EMPTY_GROWTH, type GraphGrowth } from "./cache";
import { orbGravity } from "./cursor";
import { keepSeedComponent } from "../../shared/connected";
import { MAX_NODE_CAP, MIN_NODE_CAP } from "../../shared/constants";
import type { EntityType, ExploreMode, GraphLink, GraphNode, GraphPayload } from "../../shared/types";
import { usePref } from "./prefs";
import { EntityPlayButton } from "./EntityPlay";
import { PATH_SOURCE, usePlayer } from "./player";
import { Popover } from "./Popover";
import { THEME_MOTION_MS, readLivePalette, useTheme, type ThemePalette } from "./theme";

type DrawNode = GraphNode & { x?: number; y?: number; vx?: number; vy?: number; fx?: number; fy?: number };

type SimLink = {
  source: string | DrawNode;
  target: string | DrawNode;
  kind: GraphLink["kind"];
  score?: number;
};

type SimGraph = { nodes: DrawNode[]; links: SimLink[] };
type PlainGraph = { nodes: GraphNode[]; links: GraphLink[] };
type ExploreLayout = "proximity" | "rings";
type GraphLayout = ExploreLayout | "path";
type Strength = number | ((...args: never[]) => number);

type NodeMenu = {
  name: string;
  seed: boolean;
  entityType: EntityType;
  discogsId: number;
  left: number;
  top: number;
};

type HoldMenu = {
  pointerId: number;
  x: number;
  y: number;
  node: DrawNode;
  timer: number;
};

type Box = { x: number; y: number; w: number; h: number };

const TYPES: EntityType[] = ["artist", "label", "release"];
const EXPLORE_LAYOUTS: ExploreLayout[] = ["proximity", "rings"];
const LAYOUT_LABEL: Record<ExploreLayout, string> = { proximity: "Proximity", rings: "Rings" };
const FOCUS_ZOOM = 2.4;
// Screen pixels kept clear around a fitted neighborhood.
const FIT_PAD = 72;
// The layout spreads a little after the first frame. Fit once with this slack so the camera never has to chase it.
const FIT_ROOM = 0.8;
// A one-node graph would otherwise scale until the dot fills the canvas.
const MAX_FIT_ZOOM = 4;
const PATH_STEP = 150;
const PATH_STAGGER = 36;
const PATH_JITTER_X = 20;
const PATH_JITTER_Y = 32;
const PATH_CHAR_WIDTH = 6.4;
const RING_ORDER: EntityType[] = ["artist", "label", "release"];
const RING_GAP = 175;
// Sibling spacing along a ring. Just past the collide diameter, so a fan stays put.
const RING_NODE_GAP = 32;
// Neighboring proximity seeds sit this far apart on a circle.
const SEED_GAP = 200;
// Arc spacing for a seed's own nodes. Just past the collide diameter.
const FAN_GAP = 34;
// Related peers sit a little farther out than the raw similarity curve.
const RELATED_DISTANCE_SCALE = 1.25;
// How far two labels push apart, and how hard. Short of the issued-release spring, so a release stays with its label.
const LABEL_REACH = 120;
const LABEL_PUSH = 14;
const EXPAND_BATCH = 8;
const DIM_ALPHA = 0.14;
const SELECTED_DIM_ALPHA = 0.32;
// The hover ring matches the selected stroke, drawn at a fraction of its opacity.
const HOVER_RING_ALPHA = 0.45;
const LABEL_FONT = 11;
const LAYOUT_PREF = "dis-graph-layout";
const VISIBLE_PREF = "dis-graph-types";
const FADE_TAU = 110;
const FADE_SNAP = 0.02;
const EMPTY_GRAPH: GraphPayload = { nodes: [], links: [] };
const PLAY_BUTTON = 22;
// Graph units. The play button sits this far off the node, matching the label.
const LABEL_GAP = 4;
// Hover hit circle, in graph units. Larger than the visible node so the pointer can
// reach the play button without dropping the node.
const NODE_HIT = 12;
const HOVER_CLEAR_MS = 48;
// A finger held still on a node. Past the slop, the gesture is a drag.
const HOLD_MENU_MS = 500;
const HOLD_MENU_SLOP = 10;
const BREATH_MS = 3900;
const PULSE_MS = 5200;
const AURA_FADE_TAU = 240;
const AURA_SETTLE_TAU = 300;

export function GraphView({
  payload,
  selectedId,
  highlightId = null,
  nodeCap,
  onNodeCapChange,
  onSelect,
  onToggleSeed,
  onReplaceSeed,
  seedCount = 0,
  onExploreNode,
  onStartPath,
  emptyMessage = "Add a seed to draw the neighborhood.",
  showNodeCap = true,
  layout = "force",
  relatedType,
  exploreMode,
  loading = false,
  emptyItalic = false,
  growth = EMPTY_GROWTH,
  growthKey = "",
  onGrowth,
}: {
  payload: GraphPayload | null;
  selectedId: string | null;
  highlightId?: string | null;
  nodeCap: number;
  onNodeCapChange: (value: number) => void;
  onSelect: (type: DrawNode["entityType"], id: number) => void;
  onToggleSeed?: (node: { entityType: EntityType; discogsId: number; name: string; seed: boolean }) => void;
  onReplaceSeed?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  seedCount?: number;
  onExploreNode?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onStartPath?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  emptyMessage?: string;
  showNodeCap?: boolean;
  layout?: "force" | "path";
  relatedType?: EntityType;
  exploreMode?: ExploreMode;
  loading?: boolean;
  emptyItalic?: boolean;
  /** Extra nodes for this graph. Held outside the view so a mode switch can bring them back. */
  growth?: GraphGrowth;
  growthKey?: string;
  onGrowth?: (key: string, growth: GraphGrowth) => void;
}) {
  const { theme } = useTheme();
  const paletteRef = useRef<ThemePalette>(readLivePalette());
  const paintedTheme = useRef(theme);
  const [blending, setBlending] = useState(false);
  useEffect(() => {
    if (paintedTheme.current === theme) return;
    paintedTheme.current = theme;
    paletteRef.current = readLivePalette();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    setBlending(true);
    const id = window.setTimeout(() => setBlending(false), THEME_MOTION_MS + 60);
    return () => window.clearTimeout(id);
  }, [theme]);
  const ref = useRef<ForceGraphMethods | undefined>(undefined);
  const frameRef = useRef<HTMLDivElement>(null);
  const settingsRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<NodeMenu | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [visible, setVisible] = usePref(VISIBLE_PREF, DEFAULT_VISIBLE, parseVisible, serializeVisible);
  const [exploreLayout, setExploreLayout] = usePref<ExploreLayout>(LAYOUT_PREF, "proximity", parseLayout, (value) => value);
  const [fading, setFading] = useState(false);
  const [auraMoving, setAuraMoving] = useState(false);
  const auraMovingRef = useRef(false);
  const session = usePlayer().session;
  const nowPlaying = useRef<{ nodes: Set<string>; link: { release: string; artists: Set<string> } | null }>({
    nodes: new Set(),
    link: null,
  });
  const aura = useRef<Aura>({
    presence: 0,
    breath: 0,
    drift: 0,
    travel: 0,
    edge: 0,
    glow: 0,
    running: false,
    active: false,
    edgeOn: false,
    glowOn: false,
    breathOrigin: 0,
    driftOrigin: 0,
    travelOrigin: 0,
    last: 0,
  });
  const motionKey = useRef("");
  const closeSettings = useCallback(() => setOpen(false), []);
  const closeMenu = useCallback(() => setMenu(null), []);
  const graphStore = useRef<{ signature: string; layout: string; data: SimGraph; cache: Map<string, DrawNode> }>({
    signature: "",
    layout: "",
    data: { nodes: [], links: [] },
    cache: new Map(),
  });
  const focusedId = useRef<string | null>(null);
  // The neighborhood last framed. A selection that arrives with that graph is not a zoom target.
  const drawnGraph = useRef<SimGraph | null>(null);
  // Nodes and frame last fitted. An expand only adds nodes, so the camera stays where the user left it.
  const framedNodes = useRef<Set<string>>(new Set());
  const framedSize = useRef({ width: 0, height: 0 });
  const framedLayout = useRef<GraphLayout | null>(null);
  const heldCamera = useRef<{ zoom: number; x: number; y: number } | null>(null);
  const labelIds = useRef<Set<string> | null>(null);
  const hoverRef = useRef<string | null>(null);
  // List hover, when that entity is actually drawn. Graph pointer hover still wins.
  const listedHover = useRef<string | null>(null);
  const hoverLock = useRef(false);
  // Force-graph keeps the last pointer position, so a pointer that has left the frame
  // would otherwise keep the node under that stale point hovered.
  const pointerInside = useRef(false);
  const pointer = useRef({ x: 0, y: 0 });
  const hoverClear = useRef<number | null>(null);
  const playRef = useRef<HTMLDivElement>(null);
  const expandRef = useRef<HTMLDivElement>(null);
  const openMenuRef = useRef<(node: DrawNode, clientX: number, clientY: number) => void>(() => {});
  const nodeAtPointer = useRef<(clientX: number, clientY: number) => DrawNode | null>(() => null);
  // Set while a long-press menu is opening, so the lift does not also select the node.
  const suppressNodeClick = useRef(false);
  const holdMenu = useRef<HoldMenu | null>(null);
  const holdOpen = useRef<number | null>(null);
  const [hoverNode, setHoverNode] = useState<DrawNode | null>(null);
  const expandingRef = useRef<string | null>(null);
  const [expandingId, setExpandingId] = useState<string | null>(null);
  const nodeAlpha = useRef(new Map<string, number>());
  const linkAlpha = useRef(new Map<string, number>());
  const fadeClock = useRef(0);
  const fadingRef = useRef(false);
  const activeLayout: GraphLayout = layout === "path" ? "path" : exploreLayout;
  const layoutRef = useRef(activeLayout);
  layoutRef.current = activeLayout;
  // The path playlist travels along an edge. Play on an entity, including a node in the path, uses the node glow.
  const pathPlaylist = activeLayout === "path" && session?.source === PATH_SOURCE;
  const linkActive = pathPlaylist && session?.releaseId != null;
  const nodeActive = session != null && !pathPlaylist;
  const auraRunning = session != null && !session.paused && (nodeActive || linkActive);
  const trackKey = session ? session.trackKey : "";
  if (trackKey !== motionKey.current) {
    const previous = motionKey.current;
    motionKey.current = trackKey;
    if (auraRunning && previous) {
      aura.current.travel = 0;
      aura.current.travelOrigin = performance.now();
    }
  }
  setAuraIntent(aura.current, nodeActive || linkActive, auraRunning, linkActive && auraRunning, nodeActive, performance.now());
  const auraLive =
    auraRunning ||
    aura.current.breath > 0.015 ||
    aura.current.drift > 0.015 ||
    aura.current.travel > 0.015 ||
    aura.current.edge > 0.015 ||
    Math.abs(aura.current.presence - (nodeActive || linkActive ? 1 : 0)) > 0.015 ||
    Math.abs(aura.current.glow - (nodeActive ? 1 : 0)) > 0.015;
  if (linkActive && session?.releaseId != null) {
    nowPlaying.current.link = {
      release: `release:${session.releaseId}`,
      artists: new Set(session.artists.flatMap((artist) => (artist.id == null ? [] : [`artist:${artist.id}`]))),
    };
  } else if (activeLayout !== "path" || aura.current.edge < 0.015) {
    nowPlaying.current.link = null;
  }

  const extra = layout !== "path" ? growth.extra : EMPTY_GRAPH;
  const shown = useMemo(() => mergePayload(payload, extra), [payload, extra]);
  const projected = useMemo(() => {
    const graph = projectGraph(shown, visible);
    // Hiding releases drops the only edge between an artist and a label. Keep the component that still touches a seed.
    if (layout === "path") return graph;
    return keepSeedComponent(graph.nodes, graph.links);
  }, [shown, visible, layout]);
  const data = useMemo(() => {
    const signature = activeLayout === "path" ? orderedSignature(projected) : graphSignature(projected);
    const store = graphStore.current;
    const layoutChanged = store.layout !== activeLayout;
    if (signature === store.signature && !layoutChanged) {
      for (const node of projected.nodes) {
        const cached = store.cache.get(node.id);
        if (cached) cached.year = node.year ?? cached.year;
      }
      return store.data;
    }
    // Keep the same node objects so x/y survive. A fresh object list makes the
    // force layout treat every node as new and fly in from the origin.
    store.signature = signature;
    store.layout = activeLayout;
    store.data = adoptGraph(
      projected,
      store.cache,
      activeLayout,
      layoutChanged,
      relatedType,
      exploreMode === "related",
    );
    return store.data;
  }, [projected, activeLayout, relatedType, exploreMode]);
  listedHover.current = highlightId != null && data.nodes.some((node) => node.id === highlightId) ? highlightId : null;
  if (nodeActive && session) nowPlaying.current.nodes = playingNodeIds(session, data.links);
  else if (aura.current.glow < 0.015) nowPlaying.current.nodes = EMPTY_IDS;

  const ready = size.width > 0 && size.height > 0;

  useEffect(() => {
    if (auraLive || auraMoving) ref.current?.resumeAnimation();
  }, [auraLive, auraMoving]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const measure = () => {
      const width = frame.clientWidth;
      const height = frame.clientHeight;
      setSize((current) => (current.width === width && current.height === height ? current : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!ready) return;
    const graph = ref.current;
    if (!graph) return;
    // Label repulsion is a proximity concern. Rings and the path layout space nodes on their own.
    if (activeLayout !== "proximity") putForce(graph, "labelSpread", null);
    if (activeLayout === "path") return;
    // Rings hold their shape with a positioning force, so link strength stays low.
    const linkForce = asForce(graph.d3Force("link"));
    const chargeForce = asForce(graph.d3Force("charge"));
    const related = exploreMode === "related";
    linkForce?.distance?.((link) => linkDistance(link, activeLayout, related));
    const centerForce = asForce(graph.d3Force("center"));
    if (activeLayout === "rings") {
      const radii = ringRadii(data.nodes, relatedType);
      writeStrength(linkForce, 0.012);
      writeStrength(chargeForce, -4);
      writeStrength(centerForce, 1);
      putForce(graph, "radial", forceRadial<DrawNode>((node) => ringRadius(node, radii), 0, 0).strength(0.95));
      putForce(graph, "collide", forceCollide<DrawNode>(14));
    } else {
      // Similarity holds its rest length. Issued records and sublabels sit on their label; a credit only draws that clump toward the artist.
      // Rest lengths are longer than the collide diameter, so this only breaks up a pile, such as many artists on one seed.
      // Center only slides the cloud's midpoint to the origin. A lighter charge keeps an outer fan from inflating into one big ring.
      writeStrength(linkForce, ((link: SimLink) => proximityStrength(link)) as Strength);
      writeStrength(chargeForce, -12);
      writeStrength(centerForce, 1);
      putForce(graph, "radial", null);
      putForce(graph, "collide", forceCollide<DrawNode>(14));
      // A pairwise push between labels only. A stronger charge on every node would also
      // peel releases off the label they were issued by.
      putForce(graph, "labelSpread", forceLabelSpread());
    }
    graph.d3ReheatSimulation();
  }, [data, ready, activeLayout, relatedType, exploreMode]);

  useEffect(() => {
    // Path framing fits the whole chain. Both explore layouts zoom to a node picked after the graph is already on screen.
    if (activeLayout === "path") return;
    if (!selectedId) {
      focusedId.current = null;
      drawnGraph.current = data;
      return;
    }
    if (!ready) return;
    // Drawing a neighborhood fits every node. The seed is selected as part of
    // that draw, and zooming to it would crop the graph that just arrived.
    if (drawnGraph.current !== data) {
      drawnGraph.current = data;
      focusedId.current = selectedId;
      return;
    }
    if (focusedId.current === selectedId) return;
    const node = data.nodes.find((item) => item.id === selectedId);
    const graph = ref.current;
    if (!graph || !node || node.x == null || node.y == null || !Number.isFinite(node.x) || !Number.isFinite(node.y)) return;
    focusedId.current = selectedId;
    // Zoom first so the center tween runs last and lands on the node.
    graph.zoom(FOCUS_ZOOM, 500);
    graph.centerAt(node.x, node.y, 500);
  }, [selectedId, data, ready, activeLayout]);

  // Snapshot before the graph child applies the new data. That update refits by node count
  // during the child render, which is before the effect below can read the camera.
  const sizeChanged = framedSize.current.width !== size.width || framedSize.current.height !== size.height;
  const layoutChanged = framedLayout.current !== activeLayout;
  const holdCamera =
    activeLayout !== "path" && ready && data.nodes.length > 0 && !sizeChanged && !layoutChanged && keepsFramedNodes(framedNodes.current, data.nodes);
  if (holdCamera && ref.current) {
    const zoom = ref.current.zoom();
    const center = ref.current.centerAt();
    heldCamera.current = typeof zoom === "number" && center ? { zoom, x: center.x, y: center.y } : null;
  } else {
    heldCamera.current = null;
  }

  useLayoutEffect(() => {
    if (activeLayout === "path" || !ready || data.nodes.length === 0) return;
    const graph = ref.current;
    if (!graph) return;
    const hold = heldCamera.current;
    framedNodes.current = new Set(data.nodes.map((node) => node.id));
    framedSize.current = { width: size.width, height: size.height };
    framedLayout.current = activeLayout;
    if (hold) {
      // The library may already have zoomed to fit the larger node count. Put the view back.
      graph.zoom(hold.zoom, 0);
      graph.centerAt(hold.x, hold.y, 0);
      const soon = window.setTimeout(() => {
        const live = ref.current;
        if (!live) return;
        live.zoom(hold.zoom, 0);
        live.centerAt(hold.x, hold.y, 0);
      }, 50);
      return () => window.clearTimeout(soon);
    }
    const framed = fitNeighborhood(graph, size.width, size.height);
    // The graph library applies its own zoom just after mount. Put the same frame back; don't follow the simulation.
    const soon = window.setTimeout(() => {
      const live = ref.current;
      if (!live || !framed) return;
      if (Math.abs(live.zoom() - framed.scale) <= 0.015) return;
      live.zoom(framed.scale, 0);
      live.centerAt(framed.x, framed.y, 0);
    }, 50);
    return () => window.clearTimeout(soon);
  }, [activeLayout, ready, data, size.width, size.height]);

  useEffect(() => {
    if (activeLayout !== "path" || !ready || data.nodes.length === 0) return;
    const graph = ref.current;
    if (!graph) return;
    fitPath(graph, data.nodes, size.width, size.height);
  }, [activeLayout, ready, data, size.width, size.height]);

  const prepareLabels = useCallback(
    (context: CanvasRenderingContext2D, scale: number) => {
      paletteRef.current = readLivePalette();
      const hover = activeLayout === "path" ? null : hoverRef.current;
      const moving = easeHover(data.nodes, data.links, hover, selectedId, nodeAlpha.current, linkAlpha.current, fadeClock);
      labelIds.current = activeLayout === "path" ? null : chooseLabels(data.nodes, hover, selectedId, scale, context);
      stepAura(aura.current, performance.now());
      const glowMoving = auraBusy(aura.current);
      if (glowMoving !== auraMovingRef.current) {
        auraMovingRef.current = glowMoving;
        setAuraMoving(glowMoving);
      }
      if (moving !== fadingRef.current) {
        fadingRef.current = moving;
        setFading(moving);
      }
    },
    [activeLayout, data.nodes, data.links, selectedId],
  );

  const paintNode = useCallback(
    (node: DrawNode, context: CanvasRenderingContext2D, scale: number) => {
      const alpha = nodeAlpha.current.get(node.id) ?? 1;
      const hovered = activeLayout !== "path" && hoverRef.current === node.id;
      drawNode(node, context, scale, node.id === selectedId, hovered, alpha, nowPlaying.current.nodes.has(node.id), aura.current, paletteRef.current);
    },
    [activeLayout, selectedId],
  );

  const paintLabels = useCallback(
    (context: CanvasRenderingContext2D, scale: number) => {
      const ids = labelIds.current;
      const hover = hoverRef.current;
      const labeled = data.nodes.filter((node) => ids == null || ids.has(node.id));
      // Hovered and selected names paint last, so a must-show label stays on top of another name.
      labeled.sort((a, b) => labelRank(a, hover, selectedId) - labelRank(b, hover, selectedId));
      for (const node of labeled) drawLabel(node, context, scale, nodeAlpha.current.get(node.id) ?? 1, paletteRef.current.fg);
    },
    [data.nodes, selectedId],
  );

  useEffect(() => {
    hoverRef.current = null;
    setHoverNode(null);
    return () => {
      if (hoverClear.current != null) window.clearTimeout(hoverClear.current);
    };
  }, [data]);

  useLayoutEffect(() => {
    const node = hoverNode;
    if (!node) return;
    let frame = 0;
    const place = () => {
      const play = playRef.current;
      const graph = ref.current;
      if (!play || !graph || node.x == null || node.y == null || !Number.isFinite(node.x) || !Number.isFinite(node.y)) return;
      const point = graph.graph2ScreenCoords(node.x, node.y);
      const radius = (node.seed ? 8 : 5) * graph.zoom();
      const gap = LABEL_GAP * graph.zoom();
      play.style.left = `${point.x - radius - gap - PLAY_BUTTON}px`;
      play.style.top = `${point.y - PLAY_BUTTON / 2}px`;
      play.style.visibility = "visible";
      const expand = expandRef.current;
      if (expand) {
        expand.style.left = `${point.x - PLAY_BUTTON / 2}px`;
        expand.style.top = `${point.y + radius + gap}px`;
        expand.style.visibility = "visible";
      }
    };
    place();
    const tick = () => {
      place();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [hoverNode]);

  function cancelHoverClear() {
    if (hoverClear.current != null) window.clearTimeout(hoverClear.current);
    hoverClear.current = null;
  }

  function releaseHover() {
    cancelHoverClear();
    hoverClear.current = window.setTimeout(() => {
      hoverClear.current = null;
      if (hoverLock.current) return;
      // Force-graph reports a node only when the object under the pointer changes.
      // A clear queued while the pointer is already on a node would drop that hover
      // and never get another report to bring it back.
      if (pointerInside.current) {
        const landed = nodeUnderPointer(pointer.current.x, pointer.current.y);
        if (landed) {
          holdHover(landed);
          return;
        }
      }
      // The pointer left the canvas. A list row can keep the same highlight going.
      if (!pointerInside.current && listedHover.current) {
        pinHighlight(listedHover.current);
        return;
      }
      clearHighlight();
    }, HOVER_CLEAR_MS);
  }

  // Squared screen distance from the pointer to a node, or null when it cannot be placed.
  function pointerDist(clientX: number, clientY: number, node: DrawNode, origin: DOMRect): number | null {
    const graph = ref.current;
    if (!graph || node.x == null || node.y == null || !Number.isFinite(node.x) || !Number.isFinite(node.y)) return null;
    const point = graph.graph2ScreenCoords(node.x, node.y);
    const dx = clientX - origin.left - point.x;
    const dy = clientY - origin.top - point.y;
    return dx * dx + dy * dy;
  }

  function pointerHitsNode(clientX: number, clientY: number, node: DrawNode): boolean {
    const graph = ref.current;
    const canvas = frameRef.current?.querySelector("canvas");
    if (!graph || !canvas) return false;
    const dist = pointerDist(clientX, clientY, node, canvas.getBoundingClientRect());
    if (dist == null) return false;
    const reach = NODE_HIT * graph.zoom();
    return dist <= reach * reach;
  }

  // Closest node whose hit circle contains the pointer. Later nodes win a tie, matching
  // the canvas hit test, which keeps the last color painted at that pixel.
  function nodeUnderPointer(clientX: number, clientY: number): DrawNode | null {
    const graph = ref.current;
    const canvas = frameRef.current?.querySelector("canvas");
    if (!graph || !canvas) return null;
    const origin = canvas.getBoundingClientRect();
    const reach = NODE_HIT * graph.zoom();
    const reachSq = reach * reach;
    let best: DrawNode | null = null;
    let bestDist = reachSq;
    for (const node of graphStore.current.data.nodes) {
      const dist = pointerDist(clientX, clientY, node, origin);
      if (dist == null || dist > bestDist) continue;
      best = node;
      bestDist = dist;
    }
    return best;
  }

  function holdChrome() {
    hoverLock.current = true;
    cancelHoverClear();
  }

  function leaveChrome(event: ReactPointerEvent) {
    hoverLock.current = false;
    const ontoGraph = event.relatedTarget instanceof Node && frameRef.current?.contains(event.relatedTarget);
    if (!ontoGraph) {
      const node = hoverNode;
      if (node && pointerHitsNode(event.clientX, event.clientY, node)) {
        cancelHoverClear();
        return;
      }
      releaseHover();
      return;
    }
    // The leave point can sit just outside a hit circle, or still inside the
    // node that owns this button, while the pointer is traveling onto another
    // node. Force-graph reports hover from its own animation frame, and only
    // when the node under the pointer changes. Retarget after this move lands,
    // or a clear queued here drops the node the graph just reported and will
    // not report again.
    requestAnimationFrame(() => {
      if (hoverLock.current) return;
      const landed = nodeUnderPointer(pointer.current.x, pointer.current.y);
      if (landed) {
        holdHover(landed);
        return;
      }
      releaseHover();
    });
  }

  async function expandNode(node: DrawNode) {
    if (!payload || !shown || expandingRef.current || !onGrowth) return;
    if (expandSpent(growth, payload, node.id)) return;
    const key = growthKey;
    const prior = growth;
    expandingRef.current = node.id;
    setExpandingId(node.id);
    try {
      const present = shown.nodes.map((item) => ({ type: item.entityType, id: item.discogsId }));
      const added = await api.expand(node.entityType, node.discogsId, present, EXPAND_BATCH);
      const exhausted = new Set(prior.exhausted);
      // A short page is the end of that node's ordered neighbors.
      if (added.nodes.length < EXPAND_BATCH) exhausted.add(node.id);
      // Keep links that touch the graph already on screen. Those ends are not in the extra set yet.
      onGrowth(key, { extra: appendPayload(prior.extra, added), exhausted });
    } catch {
      // A failed lookup leaves the button ready for another try.
    } finally {
      expandingRef.current = null;
      setExpandingId(null);
    }
  }

  function holdHover(node: DrawNode) {
    cancelHoverClear();
    const same = hoverRef.current === node.id;
    hoverRef.current = node.id;
    setHoverNode((current) => (current?.id === node.id ? current : node));
    if (same) return;
    if (layoutRef.current !== "path") {
      fadeClock.current = 0;
      setFading(true);
    }
  }

  // Same neighbor fade as a hovered node, without the play button that follows the pointer.
  function pinHighlight(id: string) {
    cancelHoverClear();
    const same = hoverRef.current === id;
    hoverRef.current = id;
    setHoverNode(null);
    if (same) return;
    if (layoutRef.current !== "path") {
      fadeClock.current = 0;
      setFading(true);
    }
  }

  function clearHighlight() {
    cancelHoverClear();
    if (hoverRef.current == null) {
      setHoverNode(null);
      return;
    }
    hoverRef.current = null;
    setHoverNode(null);
    if (layoutRef.current !== "path") {
      fadeClock.current = 0;
      setFading(true);
    }
  }

  useEffect(() => {
    if (layoutRef.current === "path") return;
    const listed = listedHover.current;
    if (pointerInside.current) {
      if (listed) return;
      const landed = nodeUnderPointer(pointer.current.x, pointer.current.y);
      if (landed) holdHover(landed);
      else clearHighlight();
      return;
    }
    if (listed) pinHighlight(listed);
    else clearHighlight();
  }, [highlightId]);

  useEffect(() => {
    if (layoutRef.current === "path" || pointerInside.current) return;
    const listed = listedHover.current;
    if (listed) pinHighlight(listed);
  }, [data]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const leaveGraph = () => {
      hoverLock.current = false;
      releaseHover();
    };
    const leave = (event: PointerEvent) => {
      if (event.relatedTarget instanceof Node && frame.contains(event.relatedTarget)) return;
      leaveGraph();
    };
    // A pointer event outside the frame means the node is no longer hovered, including when the
    // pointer jumps away without a move across the canvas.
    const away = (event: PointerEvent) => {
      pointer.current = { x: event.clientX, y: event.clientY };
      const target = event.target;
      if (
        target instanceof Node &&
        (frame.contains(target) || playRef.current?.contains(target) || expandRef.current?.contains(target))
      ) {
        pointerInside.current = true;
        return;
      }
      pointerInside.current = false;
      leaveGraph();
    };
    frame.addEventListener("pointerleave", leave);
    window.addEventListener("pointermove", away, true);
    window.addEventListener("pointerdown", away, true);
    return () => {
      frame.removeEventListener("pointerleave", leave);
      window.removeEventListener("pointermove", away, true);
      window.removeEventListener("pointerdown", away, true);
    };
  }, []);

  function openNodeMenu(node: DrawNode, clientX: number, clientY: number) {
    setOpen(false);
    setMenu({
      name: node.name,
      seed: node.seed,
      entityType: node.entityType,
      discogsId: node.discogsId,
      ...menuPosition(
        clientX,
        clientY,
        menuHeight(onToggleSeed != null, onReplaceSeed != null && !node.seed, onExploreNode != null, onStartPath != null),
      ),
    });
  }
  openMenuRef.current = openNodeMenu;
  nodeAtPointer.current = nodeUnderPointer;

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    // The play and expand buttons sit on top of the canvas. A wheel there never reaches
    // d3-zoom, so a pinch zooms the page and a two-finger slide scrolls it. React's onWheel
    // listener is passive and cannot cancel that.
    const onWheel = (event: WheelEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(".graph-play, .graph-expand")) return;
      const canvas = frame.querySelector("canvas");
      if (!canvas) return;
      event.preventDefault();
      canvas.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: event.clientX,
          clientY: event.clientY,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          deltaZ: event.deltaZ,
          deltaMode: event.deltaMode,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
        }),
      );
    };
    frame.addEventListener("wheel", onWheel, { passive: false });
    return () => frame.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;

    const cancelHold = () => {
      const hold = holdMenu.current;
      if (!hold) return;
      window.clearTimeout(hold.timer);
      holdMenu.current = null;
    };

    // The lift after a finished hold is a click. Swallow it, or it selects the node
    // and the synthetic mousedown closes the menu that just opened.
    const swallowLift = () => {
      const swallow = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
      };
      window.addEventListener("mousedown", swallow, true);
      window.addEventListener("mouseup", swallow, true);
      window.addEventListener("click", swallow, true);
      window.setTimeout(() => {
        window.removeEventListener("mousedown", swallow, true);
        window.removeEventListener("mouseup", swallow, true);
        window.removeEventListener("click", swallow, true);
      }, 50);
    };

    // Force-graph selects the node from a requestAnimationFrame queued on pointerup.
    // Clear the guard on the frame after that, including when no click is queued.
    const releaseSuppress = () => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          suppressNodeClick.current = false;
        });
      });
    };

    const onDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch") return;
      if (holdMenu.current && event.pointerId !== holdMenu.current.pointerId) {
        cancelHold();
        return;
      }
      if (!event.isPrimary) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const canvas = frame.querySelector("canvas");
      if (!canvas || !canvas.contains(target)) return;
      const node = nodeAtPointer.current(event.clientX, event.clientY);
      if (!node) return;
      cancelHold();
      const pointerId = event.pointerId;
      const x = event.clientX;
      const y = event.clientY;
      const timer = window.setTimeout(() => {
        const hold = holdMenu.current;
        if (!hold || hold.pointerId !== pointerId) return;
        holdMenu.current = null;
        holdOpen.current = pointerId;
        suppressNodeClick.current = true;
        openMenuRef.current(hold.node, x, y);
      }, HOLD_MENU_MS);
      holdMenu.current = { pointerId, x, y, node, timer };
    };

    const onMove = (event: PointerEvent) => {
      const hold = holdMenu.current;
      if (!hold || event.pointerId !== hold.pointerId) return;
      if (Math.hypot(event.clientX - hold.x, event.clientY - hold.y) <= HOLD_MENU_SLOP) return;
      cancelHold();
    };

    const onUp = (event: PointerEvent) => {
      const hold = holdMenu.current;
      if (hold && hold.pointerId === event.pointerId) cancelHold();
      if (holdOpen.current !== event.pointerId) return;
      releaseSuppress();
      if (event.type === "pointercancel") holdOpen.current = null;
    };

    const endHoldTouch = (event: TouchEvent) => {
      const id = holdOpen.current;
      if (id == null) return;
      const matches = Array.from(event.changedTouches).some((touch) => touch.identifier === id);
      // One finger lifting is the hold, even if a browser's pointer id and touch id differ.
      const lastFinger = event.touches.length === 0 && event.changedTouches.length > 0;
      if (!matches && !lastFinger) return;
      holdOpen.current = null;
      if (event.type === "touchend") {
        event.preventDefault();
        swallowLift();
      }
      releaseSuppress();
    };

    frame.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("touchend", endHoldTouch, { passive: false });
    window.addEventListener("touchcancel", endHoldTouch);
    return () => {
      cancelHold();
      frame.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("touchend", endHoldTouch);
      window.removeEventListener("touchcancel", endHoldTouch);
    };
  }, []);

  function chooseExploreLayout(next: ExploreLayout) {
    setExploreLayout(next);
  }

  return (
    <>
      {layout !== "path" && (
        <div className="graph-settings" ref={settingsRef}>
          <button
            type="button"
            className="graph-settings-toggle"
            aria-expanded={open}
            aria-haspopup="dialog"
            aria-label="Settings"
            title="Settings"
            onClick={() => setOpen((current) => !current)}
          >
            <GearIcon />
          </button>
          <Popover open={open} onClose={closeSettings} anchorRef={settingsRef} className="graph-settings-panel">
            <fieldset>
              <legend>Layout</legend>
              <div className="graph-layout" role="tablist" aria-label="Layout">
                {EXPLORE_LAYOUTS.map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="tab"
                    aria-selected={exploreLayout === option}
                    onClick={() => chooseExploreLayout(option)}
                  >
                    {LAYOUT_LABEL[option]}
                  </button>
                ))}
              </div>
            </fieldset>
            {showNodeCap && (
              <label className="graph-cap">
                <span>Max nodes</span>
                <input
                  type="range"
                  min={MIN_NODE_CAP}
                  max={MAX_NODE_CAP}
                  step={5}
                  value={nodeCap}
                  onChange={(event) => onNodeCapChange(Number(event.target.value))}
                />
                <span className="graph-cap-value">{nodeCap}</span>
              </label>
            )}
            <fieldset>
              <legend>Show</legend>
              {TYPES.map((type) => (
                <label key={type}>
                  <input
                    type="checkbox"
                    checked={visible[type]}
                    onChange={() => setVisible((current) => ({ ...current, [type]: !current[type] }))}
                  />
                  {type}s
                </label>
              ))}
            </fieldset>
          </Popover>
        </div>
      )}
      <div className="graph-frame" ref={frameRef}>
        {loading ? (
          <div className="graph-loading" role="status" aria-label={layout === "path" ? "Searching the catalog" : "Loading the neighborhood"}>
            <ThinkingOrb state={layout === "path" ? "connecting" : "working"} size={64} theme={theme} gravity={orbGravity()} />
          </div>
        ) : !payload || data.nodes.length === 0 ? (
          <div className={`graph-empty${emptyItalic ? " loading-note" : ""}`}>
            {payload && payload.nodes.length > 0 ? "No nodes to show." : emptyMessage}
          </div>
        ) : ready ? (
          <ForceGraph2D
            ref={ref}
            width={size.width}
            height={size.height}
            graphData={data}
            backgroundColor="var(--bg)"
            nodeId="id"
            cooldownTicks={activeLayout === "rings" ? 130 : 68}
            d3AlphaDecay={0.032}
            autoPauseRedraw={!fading && !auraLive && !auraMoving && !blending}
            nodeLabel={activeLayout === "path" ? () => "" : (node) => nodePhrase(node as DrawNode)}
            linkLabel={(link) => linkPhrase(link as SimLink)}
            linkColor={(link) => linkPaint(link as SimLink, linkPresence(link as SimLink, linkAlpha.current), paletteRef.current.ink)}
            linkWidth={(link) => linkWidth(link as SimLink, linkPresence(link as SimLink, linkAlpha.current))}
            linkCanvasObjectMode={(link) => (nowPlaying.current.link && linkCarries(link as SimLink, nowPlaying.current.link) ? "after" : undefined)}
            linkCanvasObject={(link, context, scale) => {
              const play = nowPlaying.current.link;
              if (play && linkCarries(link as SimLink, play)) paintEdgePulse(link as SimLink, context, scale, aura.current, paletteRef.current);
            }}
            onNodeClick={(node) => {
              if (suppressNodeClick.current) return;
              const drawn = node as DrawNode;
              onSelect(drawn.entityType, drawn.discogsId);
            }}
            onNodeRightClick={(node, event) => {
              openNodeMenu(node as DrawNode, event.clientX, event.clientY);
            }}
            onNodeHover={(node) => {
              if (!pointerInside.current) return;
              if (node) holdHover(node as DrawNode);
              else releaseHover();
            }}
            onBackgroundRightClick={closeMenu}
            onRenderFramePre={prepareLabels}
            onRenderFramePost={paintLabels}
            nodeCanvasObject={(node, context, scale) => paintNode(node as DrawNode, context, scale)}
            nodePointerAreaPaint={(node, color, context, scale) => {
              const drawn = node as DrawNode;
              const x = drawn.x ?? 0;
              const y = drawn.y ?? 0;
              const radius = drawn.seed ? 8 : 5;
              const scaleSafe = Math.max(scale, 0.01);
              const button = PLAY_BUTTON / scaleSafe;
              context.fillStyle = color;
              context.beginPath();
              context.arc(x, y, NODE_HIT, 0, Math.PI * 2);
              // A bridge to the play button, which sits just left of the circle. The button
              // itself is HTML, so the hit area only has to meet its right edge.
              const edge = radius + LABEL_GAP;
              if (edge > NODE_HIT) context.rect(x - edge, y - button / 2, edge - NODE_HIT, button);
              // A bridge down to the expand button, which sits just below the circle.
              if (layout !== "path") {
                const below = edge + button;
                if (below > NODE_HIT) context.rect(x - button / 2, y + NODE_HIT, button, below - NODE_HIT);
              }
              context.fill();
            }}
          />
        ) : null}
        {hoverNode && ready && !loading && (
          <div
            className="graph-play"
            ref={playRef}
            style={{ visibility: "hidden" }}
            onPointerEnter={holdChrome}
            onPointerLeave={leaveChrome}
          >
            <EntityPlayButton key={hoverNode.id} type={hoverNode.entityType} id={hoverNode.discogsId} name={hoverNode.name} titled />
          </div>
        )}
        {hoverNode && ready && !loading && layout !== "path" && (
          <div className="graph-expand" ref={expandRef} style={{ visibility: "hidden" }} onPointerEnter={holdChrome} onPointerLeave={leaveChrome}>
            <button
              type="button"
              className="play-toggle"
              aria-disabled={expandSpent(growth, payload, hoverNode.id) || expandingId === hoverNode.id || undefined}
              aria-label={expandTip(expandSpent(growth, payload, hoverNode.id))}
              title={expandTip(expandSpent(growth, payload, hoverNode.id))}
              onClick={() => void expandNode(hoverNode)}
            >
              <ExpandIcon />
            </button>
          </div>
        )}
      </div>
      <Popover open={menu != null} onClose={closeMenu} className="context-menu" role="menu" style={menu ? { left: menu.left, top: menu.top } : undefined}>
        {menu && (
          <>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                void navigator.clipboard.writeText(menu.name);
                setMenu(null);
              }}
            >
              Copy text
            </button>
            {onExploreNode && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onExploreNode({
                    entityType: menu.entityType,
                    discogsId: menu.discogsId,
                    name: menu.name,
                  });
                  setMenu(null);
                }}
              >
                Explore this node
              </button>
            )}
            {onToggleSeed && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onToggleSeed({
                    entityType: menu.entityType,
                    discogsId: menu.discogsId,
                    name: menu.name,
                    seed: menu.seed,
                  });
                  setMenu(null);
                }}
              >
                {menu.seed ? "Remove seed" : "Add seed"}
              </button>
            )}
            {onReplaceSeed && !menu.seed && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onReplaceSeed({
                    entityType: menu.entityType,
                    discogsId: menu.discogsId,
                    name: menu.name,
                  });
                  setMenu(null);
                }}
              >
                {seedCount > 1 ? "Replace seeds" : "Replace seed"}
              </button>
            )}
            {onStartPath && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onStartPath({
                    entityType: menu.entityType,
                    discogsId: menu.discogsId,
                    name: menu.name,
                  });
                  setMenu(null);
                }}
              >
                Start path from here
              </button>
            )}
          </>
        )}
      </Popover>
    </>
  );
}

const DEFAULT_VISIBLE: Record<EntityType, boolean> = { artist: true, label: true, release: true };

function parseLayout(raw: string): ExploreLayout | null {
  if (raw === "rings" || raw === "proximity") return raw;
  if (raw === "force") return "proximity";
  return null;
}

function parseVisible(raw: string): Record<EntityType, boolean> | null {
  try {
    const value = JSON.parse(raw) as Partial<Record<EntityType, boolean>>;
    if (!value || typeof value !== "object") return null;
    return {
      artist: value.artist !== false,
      label: value.label !== false,
      release: value.release !== false,
    };
  } catch {
    return null;
  }
}

function serializeVisible(value: Record<EntityType, boolean>): string {
  return JSON.stringify(value);
}

function projectGraph(payload: GraphPayload | null, visible: Record<EntityType, boolean>): PlainGraph {
  if (!payload) return { nodes: [], links: [] };
  const nodes = payload.nodes.filter((node) => visible[node.entityType]);
  const ids = new Set(nodes.map((node) => node.id));
  const links = payload.links.filter((link) => ids.has(link.source) && ids.has(link.target));
  return { nodes, links };
}

function graphSignature(graph: PlainGraph): string {
  const nodes = graph.nodes.map((node) => `${node.id}\0${node.seed ? 1 : 0}\0${node.name}`).sort().join("\n");
  const links = graph.links.map((link) => `${link.kind}\0${link.source}\0${link.target}\0${link.score ?? ""}`).sort().join("\n");
  return `${nodes}\n~\n${links}`;
}

function orderedSignature(graph: PlainGraph): string {
  const nodes = graph.nodes.map((node) => `${node.id}\0${node.seed ? 1 : 0}\0${node.name}`).join("\n");
  const links = graph.links.map((link) => `${link.kind}\0${link.source}\0${link.target}\0${link.score ?? ""}`).join("\n");
  return `${nodes}\n~\n${links}`;
}

function adoptGraph(
  graph: PlainGraph,
  cache: Map<string, DrawNode>,
  layout: GraphLayout,
  layoutChanged: boolean,
  focus?: EntityType,
  related = false,
): SimGraph {
  const live = new Set(graph.nodes.map((node) => node.id));
  for (const id of cache.keys()) {
    if (!live.has(id)) cache.delete(id);
  }
  const previousSeeds = new Set<string>();
  const nodes = graph.nodes.map((node) => {
    const taken = takeNode(node, cache);
    if (taken.wasSeed) previousSeeds.add(node.id);
    return taken.node;
  });
  if (layout === "path") pinPath(nodes);
  else if (layout === "rings") {
    if (layoutChanged) arrange(nodes, graph.links, layout, focus, related);
    else {
      unpinRetiredSeeds(nodes, previousSeeds);
      pinNewSeeds(nodes, previousSeeds, "center");
      placeNewcomers(nodes, graph.links, layout, focus, related);
      dropUnplaced(nodes, graph.links, layout, focus);
    }
  } else if (layoutChanged || !seedsOnCircle(nodes)) {
    // Adding a seed used to leave the older ones pinned, so the circle never evened out.
    arrange(nodes, graph.links, "proximity", focus, related);
  } else {
    unpinRetiredSeeds(nodes, previousSeeds);
    placeProximity(nodes, graph.links, related);
  }
  return { nodes, links: graph.links.map((link) => ({ ...link })) };
}

function takeNode(node: GraphNode, cache: Map<string, DrawNode>): { node: DrawNode; wasSeed: boolean } {
  const existing = cache.get(node.id);
  if (!existing) {
    const created: DrawNode = { ...node };
    cache.set(node.id, created);
    return { node: created, wasSeed: false };
  }
  const wasSeed = existing.seed;
  existing.entityType = node.entityType;
  existing.discogsId = node.discogsId;
  existing.name = node.name;
  existing.seed = node.seed;
  existing.year = node.year ?? existing.year;
  existing.vx = 0;
  existing.vy = 0;
  return { node: existing, wasSeed };
}

function arrange(nodes: DrawNode[], links: GraphLink[], layout: ExploreLayout, focus?: EntityType, related = false) {
  for (const node of nodes) {
    delete node.fx;
    delete node.fy;
    node.vx = 0;
    node.vy = 0;
  }
  if (layout === "proximity") {
    for (const node of nodes) {
      if (node.seed) continue;
      delete node.x;
      delete node.y;
    }
    pinNewSeeds(nodes, new Set(), "circle");
    placeProximity(nodes, links, related);
    return;
  }
  pinNewSeeds(nodes, new Set(), "center");
  scatterRings(nodes, links, focus);
}

function seedPoint(index: number, count: number): { x: number; y: number } {
  if (count <= 1) return { x: 0, y: 0 };
  const radius = SEED_GAP / (2 * Math.sin(Math.PI / count));
  const angle = (index / count) * Math.PI * 2 - Math.PI;
  return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
}

function seedsOnCircle(nodes: DrawNode[]): boolean {
  const seeds = nodes.filter((node) => node.seed);
  return seeds.every((node, index) => {
    const at = seedPoint(index, seeds.length);
    return node.fx != null && node.fy != null && Math.hypot(node.fx - at.x, node.fy - at.y) < 1;
  });
}

function pinNewSeeds(nodes: DrawNode[], previousSeeds: Set<string>, mode: "circle" | "center") {
  const seeds = nodes.filter((node) => node.seed);
  seeds.forEach((node, index) => {
    if (previousSeeds.has(node.id) && node.fx != null) return;
    if (mode === "circle") {
      const at = seedPoint(index, seeds.length);
      node.fx = at.x;
      node.fy = at.y;
      node.x = at.x;
      node.y = at.y;
      node.vx = 0;
      node.vy = 0;
      return;
    }
    const spread = seeds.length === 1 ? 0 : 22;
    const angle = (index / seeds.length) * Math.PI * 2;
    node.fx = Math.cos(angle) * spread;
    node.fy = Math.sin(angle) * spread;
    node.x = node.fx;
    node.y = node.fy;
    node.vx = 0;
    node.vy = 0;
  });
}

function unpinRetiredSeeds(nodes: DrawNode[], previousSeeds: Set<string>) {
  for (const node of nodes) {
    if (!node.seed && previousSeeds.has(node.id)) {
      delete node.fx;
      delete node.fy;
    }
  }
}

function pinPath(nodes: DrawNode[]) {
  const mid = (nodes.length - 1) / 2;
  nodes.forEach((node, index) => {
    // Hashed from the id so a refreshed path keeps the same wobble.
    const jitter = pathJitter(node.id);
    const x = (index - mid) * PATH_STEP + jitter.x;
    const y = (index % 2) * PATH_STAGGER + jitter.y;
    node.fx = x;
    node.fy = y;
    node.x = x;
    node.y = y;
    node.vx = 0;
    node.vy = 0;
  });
}

function pathJitter(id: string): { x: number; y: number } {
  return {
    x: (unitHash(`${id}:x`) * 2 - 1) * PATH_JITTER_X,
    y: (unitHash(`${id}:y`) * 2 - 1) * PATH_JITTER_Y,
  };
}

function unitHash(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967296;
}

function scatterRings(nodes: DrawNode[], links: GraphLink[], focus?: EntityType) {
  const radii = ringRadii(nodes, focus);
  const order = ringOrder(focus).filter((type) => radii.has(type));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  order.forEach((type, index) => {
    const radius = radii.get(type);
    if (radius == null) return;
    const ring = nodes.filter((node) => !node.seed && node.entityType === type);
    if (index === 0) {
      placeRing(ring, radius);
      return;
    }
    placeAroundParents(ring, radius, order[index - 1], links, byId);
  });
}

function placeRing(nodes: DrawNode[], radius: number) {
  nodes.forEach((node, index) => {
    const angle = (index / Math.max(nodes.length, 1)) * Math.PI * 2 - Math.PI / 2;
    setOnRing(node, angle, radius);
  });
}

function placeAroundParents(
  nodes: DrawNode[],
  radius: number,
  parentType: EntityType,
  links: GraphLink[],
  byId: Map<string, DrawNode>,
) {
  const groups = new Map<string, DrawNode[]>();
  const orphans: DrawNode[] = [];
  for (const node of nodes) {
    const parent = ringParent(node.id, links, byId, parentType);
    if (!parent || !onRing(parent)) {
      orphans.push(node);
      continue;
    }
    const list = groups.get(parent.id) ?? [];
    list.push(node);
    groups.set(parent.id, list);
  }

  const parents = [...groups.keys()].map((id) => byId.get(id)!).sort((a, b) => nodeAngle(a) - nodeAngle(b));
  const ideal = RING_NODE_GAP / radius;
  const seated: DrawNode[] = [];
  parents.forEach((parent, index) => {
    const group = groups.get(parent.id) ?? [];
    const spacing = fanSpacing(group.length, parentRoom(parents, index), ideal);
    const span = (group.length - 1) * spacing;
    const start = nodeAngle(parent) - span / 2;
    group.forEach((node, slot) => setOnRing(node, start + slot * spacing, radius));
    seated.push(...group);
  });
  for (const node of orphans) {
    setOnRing(node, gapCenter(seated.map(nodeAngle)), radius);
    seated.push(node);
  }
}

function ringOrder(focus?: EntityType): EntityType[] {
  // Releases sit between artists and labels, since that is the link between them.
  // Mixed seeds have no single focus and use that same order.
  if (focus == null || focus === "artist") return ["artist", "release", "label"];
  const start = RING_ORDER.indexOf(focus);
  if (start <= 0) return RING_ORDER;
  return [...RING_ORDER.slice(start), ...RING_ORDER.slice(0, start)];
}

function ringRadii(nodes: DrawNode[], focus?: EntityType): Map<EntityType, number> {
  const present = ringOrder(focus).filter((type) => nodes.some((node) => !node.seed && node.entityType === type));
  const radii = new Map<EntityType, number>();
  present.forEach((type, index) => {
    radii.set(type, (index + 1) * RING_GAP);
  });
  return radii;
}

function ringRadius(node: DrawNode, radii: Map<EntityType, number>): number {
  if (node.seed) return 0;
  return radii.get(node.entityType) ?? RING_GAP;
}

function seatRingNode(
  node: DrawNode,
  nodes: DrawNode[],
  links: GraphLink[],
  radii: Map<EntityType, number>,
  focus?: EntityType,
): boolean {
  const order = ringOrder(focus).filter((type) => radii.has(type));
  const index = order.indexOf(node.entityType);
  if (index < 0) return false;
  const radius = ringRadius(node, radii);
  const parentType = index > 0 ? order[index - 1] : undefined;
  const byId = new Map(nodes.map((item) => [item.id, item]));
  if (parentType) {
    const parent = ringParent(node.id, links, byId, parentType);
    if (parent && !onRing(parent)) return false;
    if (parent) {
      const taken = nodes.filter((item) => item !== node && item.entityType === node.entityType && onRing(item)).map(nodeAngle);
      setOnRing(node, nextFanAngle(nodeAngle(parent), taken, radius), radius);
      return true;
    }
  }
  const taken = nodes.filter((item) => item !== node && item.entityType === node.entityType && onRing(item)).map(nodeAngle);
  setOnRing(node, gapCenter(taken), radius);
  return true;
}

function ringParent(id: string, links: GraphLink[], byId: Map<string, DrawNode>, type: EntityType): DrawNode | undefined {
  for (const link of links) {
    const otherId = link.source === id ? link.target : link.target === id ? link.source : "";
    const other = otherId ? byId.get(otherId) : undefined;
    if (other && other.entityType === type && !other.seed) return other;
  }
  return undefined;
}

function fanSpacing(count: number, room: number, ideal: number): number {
  if (count <= 1) return 0;
  return Math.min(ideal, room / count);
}

function parentRoom(parents: DrawNode[], index: number): number {
  if (parents.length <= 1) return Math.PI * 2;
  const angle = nodeAngle(parents[index]);
  const prev = nodeAngle(parents[(index - 1 + parents.length) % parents.length]);
  const next = nodeAngle(parents[(index + 1) % parents.length]);
  return Math.min(forwardAngle(prev, angle), forwardAngle(angle, next));
}

function nextFanAngle(origin: number, taken: number[], radius: number): number {
  const step = RING_NODE_GAP / Math.max(radius, 1);
  const clear = (angle: number) => taken.every((held) => angleDistance(angle, held) >= step * 0.9);
  const limit = taken.length + 1;
  for (let i = 0; i <= limit; i++) {
    const candidates = i === 0 ? [origin] : [origin + i * step, origin - i * step];
    for (const angle of candidates) {
      if (clear(angle)) return angle;
    }
  }
  return origin + limit * step;
}

function gapCenter(angles: number[]): number {
  if (angles.length === 0) return -Math.PI / 2;
  const sorted = [...angles].sort((a, b) => a - b);
  let best = -1;
  let at = sorted[0];
  for (let i = 0; i < sorted.length; i++) {
    const current = sorted[i];
    const next = i + 1 < sorted.length ? sorted[i + 1] : sorted[0] + Math.PI * 2;
    const gap = next - current;
    if (gap > best) {
      best = gap;
      at = current + gap / 2;
    }
  }
  return at;
}

function setOnRing(node: DrawNode, angle: number, radius: number) {
  node.x = Math.cos(angle) * radius;
  node.y = Math.sin(angle) * radius;
  node.vx = 0;
  node.vy = 0;
}

function onRing(node: DrawNode): boolean {
  if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) return false;
  return Math.hypot(node.x ?? 0, node.y ?? 0) >= 40;
}

function nodeAngle(node: DrawNode): number {
  const angle = Math.atan2(node.y ?? 0, node.x ?? 0);
  return angle < 0 ? angle + Math.PI * 2 : angle;
}

function forwardAngle(from: number, to: number): number {
  const turn = (to - from) % (Math.PI * 2);
  return turn < 0 ? turn + Math.PI * 2 : turn;
}

function angleDistance(a: number, b: number): number {
  const gap = Math.abs(a - b) % (Math.PI * 2);
  return Math.min(gap, Math.PI * 2 - gap);
}

function placedBBox(graph: ForceGraphMethods): { x: [number, number]; y: [number, number] } | null {
  const bbox = graph.getGraphBbox((node) => {
    const placed = node as DrawNode;
    return Number.isFinite(placed.x) && Number.isFinite(placed.y);
  });
  if (!bbox || !Number.isFinite(bbox.x[0]) || !Number.isFinite(bbox.x[1]) || !Number.isFinite(bbox.y[0]) || !Number.isFinite(bbox.y[1])) {
    return null;
  }
  return bbox;
}

function keepsFramedNodes(previous: Set<string>, nodes: { id: string }[]): boolean {
  if (previous.size === 0) return false;
  const ids = new Set(nodes.map((node) => node.id));
  for (const id of previous) if (!ids.has(id)) return false;
  return true;
}

function fitNeighborhood(
  graph: ForceGraphMethods | undefined,
  width: number,
  height: number,
): { scale: number; x: number; y: number } | null {
  if (!graph || width <= 0 || height <= 0) return null;
  const bbox = placedBBox(graph);
  if (!bbox) return null;
  const spanX = Math.max(bbox.x[1] - bbox.x[0], 1);
  const spanY = Math.max(bbox.y[1] - bbox.y[0], 1);
  const scale = Math.min(MAX_FIT_ZOOM, Math.max(width - FIT_PAD * 2, 1) / spanX, Math.max(height - FIT_PAD * 2, 1) / spanY) * FIT_ROOM;
  const framed = { scale: Math.max(scale, 0.05), x: (bbox.x[0] + bbox.x[1]) / 2, y: (bbox.y[0] + bbox.y[1]) / 2 };
  // Zoom first so the center lands at the final scale.
  graph.zoom(framed.scale, 0);
  graph.centerAt(framed.x, framed.y, 0);
  return framed;
}

function fitPath(graph: ForceGraphMethods, nodes: DrawNode[], width: number, height: number) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    const x = node.x ?? 0;
    const y = node.y ?? 0;
    const label = node.name.length * PATH_CHAR_WIDTH;
    minX = Math.min(minX, x - 14);
    maxX = Math.max(maxX, x + 14 + label);
    minY = Math.min(minY, y - 14);
    maxY = Math.max(maxY, y + 14);
  }
  const pad = 36;
  const spanX = Math.max(maxX - minX, 1);
  const spanY = Math.max(maxY - minY, 1);
  const scale = Math.min(FOCUS_ZOOM, (width - pad * 2) / spanX, (height - pad * 2) / spanY);
  graph.zoom(Math.max(scale, 0.15), 400);
  graph.centerAt((minX + maxX) / 2, (minY + maxY) / 2, 400);
}

type ProximitySeat = { node: DrawNode; link: GraphLink };

function placeProximity(nodes: DrawNode[], links: GraphLink[], related: boolean) {
  const hasPoint = (node: DrawNode) => Number.isFinite(node.x) && Number.isFinite(node.y);
  const seeds = nodes.filter((node) => node.seed && hasPoint(node));
  const seedById = new Map(seeds.map((node) => [node.id, node]));
  const groups = new Map<string, { seeds: DrawNode[]; seats: ProximitySeat[] }>();
  const later: DrawNode[] = [];
  for (const node of nodes) {
    if (node.seed || hasPoint(node)) continue;
    const ties = seedTies(node.id, links, seedById);
    if (ties.length === 0) {
      later.push(node);
      continue;
    }
    const key = ties.map((tie) => tie.seed.id).sort().join("|");
    const group = groups.get(key) ?? { seeds: ties.map((tie) => tie.seed), seats: [] };
    group.seats.push({ node, link: preferSimilar(ties).link });
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.seats.sort((a, b) => a.node.name.localeCompare(b.node.name) || a.node.id.localeCompare(b.node.id));
    if (group.seeds.length === 1) placeFan(group.seats, group.seeds[0], seeds.length === 1, related);
    else placeBetween(group.seats, group.seeds);
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  let rest = later;
  for (let pass = 0; pass < nodes.length && rest.length > 0; pass++) {
    const next: DrawNode[] = [];
    const ready: { node: DrawNode; anchor: DrawNode; link: GraphLink }[] = [];
    for (const node of rest) {
      const anchor = anchoredNeighbor(node.id, links, byId);
      if (!anchor) next.push(node);
      else ready.push({ node, anchor: anchor.node, link: anchor.link });
    }
    const byAnchor = new Map<string, typeof ready>();
    for (const item of ready) {
      const list = byAnchor.get(item.anchor.id) ?? [];
      list.push(item);
      byAnchor.set(item.anchor.id, list);
    }
    for (const group of byAnchor.values()) {
      const anchor = group[0].anchor;
      const outward = Math.atan2(anchor.y ?? 0, anchor.x ?? 0);
      group.sort((a, b) => a.node.name.localeCompare(b.node.name) || a.node.id.localeCompare(b.node.id));
      group.forEach((item, index) => {
        const arc = Math.PI * 0.7;
        const angle = group.length === 1 ? outward : outward + (index / (group.length - 1) - 0.5) * arc;
        const distance = Math.min(proximityDistance(item.link, related), 84);
        setStill(item.node, (anchor.x ?? 0) + Math.cos(angle) * distance, (anchor.y ?? 0) + Math.sin(angle) * distance);
      });
    }
    if (next.length === rest.length) break;
    rest = next;
  }
}

function seedTies(
  id: string,
  links: GraphLink[],
  seedById: Map<string, DrawNode>,
): { seed: DrawNode; link: GraphLink }[] {
  const ties = new Map<string, { seed: DrawNode; link: GraphLink }>();
  for (const link of links) {
    const otherId = link.source === id ? link.target : link.target === id ? link.source : "";
    const seed = otherId ? seedById.get(otherId) : undefined;
    if (!seed) continue;
    const current = ties.get(seed.id);
    if (!current || (link.kind === "SIMILAR" && current.link.kind !== "SIMILAR")) ties.set(seed.id, { seed, link });
  }
  return [...ties.values()];
}

function preferSimilar(ties: { seed: DrawNode; link: GraphLink }[]): { seed: DrawNode; link: GraphLink } {
  return ties.find((tie) => tie.link.kind === "SIMILAR") ?? ties[0];
}

function placeFan(seats: ProximitySeat[], seed: DrawNode, sole: boolean, related: boolean) {
  const arc = sole ? Math.PI * 2 : Math.PI * 1.2;
  const outward = sole ? -Math.PI / 2 : Math.atan2(seed.y ?? 0, seed.x ?? 0);
  const spots = related ? similarSpots(seats, arc, outward) : packedSpots(seats.length, arc, outward);
  seats.forEach((seat, index) => {
    const spot = spots[index];
    setStill(seat.node, (seed.x ?? 0) + Math.cos(spot.angle) * spot.radius, (seed.y ?? 0) + Math.sin(spot.angle) * spot.radius);
  });
}

function similarSpots(seats: ProximitySeat[], arc: number, outward: number): { radius: number; angle: number }[] {
  const full = arc > Math.PI * 1.9;
  return seats.map((seat, index) => ({
    radius: proximityDistance(seat.link, true),
    angle: full ? outward + (index / Math.max(seats.length, 1)) * arc : fanAngle(index, seats.length, arc, outward),
  }));
}

function packedSpots(count: number, arc: number, outward: number): { radius: number; angle: number }[] {
  const spots: { radius: number; angle: number }[] = [];
  let radius = 80;
  let left = count;
  const full = arc > Math.PI * 1.9;
  while (left > 0) {
    const slots = Math.max(1, Math.floor((radius * arc) / FAN_GAP));
    const take = Math.min(left, slots);
    for (let index = 0; index < take; index++) {
      const angle = full ? outward + (index / take) * arc : fanAngle(index, take, arc, outward);
      spots.push({ radius, angle });
    }
    left -= take;
    radius += FAN_GAP;
  }
  return spots;
}

function fanAngle(index: number, count: number, arc: number, outward: number): number {
  if (count <= 1) return outward;
  return outward + (index / (count - 1) - 0.5) * arc;
}

function placeBetween(seats: ProximitySeat[], seeds: DrawNode[]) {
  let cx = 0;
  let cy = 0;
  for (const seed of seeds) {
    cx += seed.x ?? 0;
    cy += seed.y ?? 0;
  }
  cx /= seeds.length;
  cy /= seeds.length;
  let ax = seeds[0];
  let bx = seeds[1] ?? seeds[0];
  let best = -1;
  for (let i = 0; i < seeds.length; i++) {
    for (let j = i + 1; j < seeds.length; j++) {
      const gap = Math.hypot((seeds[i].x ?? 0) - (seeds[j].x ?? 0), (seeds[i].y ?? 0) - (seeds[j].y ?? 0));
      if (gap > best) {
        best = gap;
        ax = seeds[i];
        bx = seeds[j];
      }
    }
  }
  let tx = (bx.x ?? 0) - (ax.x ?? 0);
  let ty = (bx.y ?? 0) - (ax.y ?? 0);
  const span = Math.hypot(tx, ty) || 1;
  tx /= span;
  ty /= span;
  const cols = Math.ceil(Math.sqrt(seats.length));
  const rows = Math.ceil(seats.length / cols);
  seats.forEach((seat, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const along = (col - (cols - 1) / 2) * FAN_GAP;
    const across = (row - (rows - 1) / 2) * FAN_GAP;
    setStill(seat.node, cx + tx * along - ty * across, cy + ty * along + tx * across);
  });
}

function setStill(node: DrawNode, x: number, y: number) {
  node.x = x;
  node.y = y;
  node.vx = 0;
  node.vy = 0;
}

function placeNewcomers(
  nodes: DrawNode[],
  links: GraphLink[],
  layout: ExploreLayout,
  focus?: EntityType,
  related = false,
) {
  const placed = (node: DrawNode) => Number.isFinite(node.x) && Number.isFinite(node.y);
  if (!nodes.some(placed)) return;
  const radii = layout === "rings" ? ringRadii(nodes, focus) : null;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  let pending = nodes.filter((node) => node.fx == null && !placed(node));
  for (let pass = 0; pass < nodes.length && pending.length > 0; pass++) {
    const next: DrawNode[] = [];
    for (const node of pending) {
      if (radii) {
        if (!seatRingNode(node, nodes, links, radii, focus)) next.push(node);
        continue;
      }
      const anchor = anchoredNeighbor(node.id, links, byId);
      if (!anchor) {
        next.push(node);
        continue;
      }
      const angle = (byId.size - pending.length + next.length) * 2.4;
      const distance = proximityDistance(anchor.link, related);
      node.x = anchor.node.x! + Math.cos(angle) * distance;
      node.y = anchor.node.y! + Math.sin(angle) * distance;
    }
    if (next.length === pending.length) break;
    pending = next;
  }
}

function dropUnplaced(nodes: DrawNode[], links: GraphLink[], layout: ExploreLayout, focus?: EntityType) {
  const loose = nodes.filter((node) => !Number.isFinite(node.x) || !Number.isFinite(node.y));
  if (loose.length === 0 || layout === "proximity") return;
  const radii = ringRadii(nodes, focus);
  let pending = loose;
  for (let pass = 0; pass < nodes.length && pending.length > 0; pass++) {
    const next: DrawNode[] = [];
    for (const node of pending) {
      if (!seatRingNode(node, nodes, links, radii, focus)) next.push(node);
    }
    if (next.length === pending.length) break;
    pending = next;
  }
  pending.forEach((node, index) => {
    const radius = ringRadius(node, radii);
    const angle = (index / Math.max(pending.length, 1)) * Math.PI * 2;
    setOnRing(node, angle, radius);
  });
}

function anchoredNeighbor(
  id: string,
  links: GraphLink[],
  byId: Map<string, DrawNode>,
): { node: DrawNode; link: GraphLink } | undefined {
  for (const link of links) {
    const otherId = link.source === id ? link.target : link.target === id ? link.source : "";
    const other = otherId ? byId.get(otherId) : undefined;
    if (other && Number.isFinite(other.x) && Number.isFinite(other.y)) return { node: other, link };
  }
  return undefined;
}

function neighborIds(links: SimLink[], id: string): Set<string> {
  const ids = new Set<string>([id]);
  for (const link of links) {
    const source = endpointId(link.source);
    const target = endpointId(link.target);
    if (source === id) ids.add(target);
    else if (target === id) ids.add(source);
  }
  return ids;
}

function endpointId(end: string | DrawNode): string {
  return typeof end === "string" ? end : end.id;
}

function endpointType(end: string | DrawNode): EntityType | null {
  if (typeof end !== "string") return end.entityType;
  const type = end.slice(0, end.indexOf(":"));
  if (type === "artist" || type === "label" || type === "release") return type;
  return null;
}

function crossRelease(link: SimLink): boolean {
  const source = endpointType(link.source);
  const target = endpointType(link.target);
  return (source === "release") !== (target === "release");
}

function nodePhrase(node: DrawNode): string {
  const year = node.entityType === "release" && node.year ? ` (${node.year})` : "";
  return `${node.name}${year} · ${node.entityType}`;
}

function linkPhrase(link: SimLink): string {
  // Artist and label lists sort related releases by year, and that year is stored on the
  // similarity edge. It is not a score, so the edge stays "similar".
  if (link.kind === "SIMILAR") return link.score && !crossRelease(link) ? `similar ${link.score}` : "similar";
  if (link.kind === "PRIMARY_ON") return "credited on";
  if (link.kind === "APPEARS_ON") return "appears on";
  if (link.kind === "REMIXED") return "remixed";
  if (link.kind === "ISSUED") return "issued by";
  if (link.kind === "ALIAS_OF") return "alias of";
  if (link.kind === "MEMBER_OF") return "member of";
  return "sublabel of";
}

function linkKey(link: SimLink): string {
  return `${link.kind}|${endpointId(link.source)}|${endpointId(link.target)}`;
}

function linkPresence(link: SimLink, alphas: Map<string, number>): number {
  return alphas.get(linkKey(link)) ?? 1;
}

function linkPaint(link: SimLink, presence: number, ink: readonly [number, number, number]): string {
  const full = link.kind === "SIMILAR" ? 0.85 : 0.35;
  const opacity = 0.05 + (full - 0.05) * presence;
  const [r, g, b] = ink;
  return `rgba(${r},${g},${b},${opacity})`;
}

function linkWidth(link: SimLink, presence: number): number {
  const full = link.kind === "SIMILAR" ? 1.5 : 0.7;
  return 0.4 + (full - 0.4) * presence;
}

function easeHover(
  nodes: DrawNode[],
  links: SimLink[],
  hoverId: string | null,
  selectedId: string | null,
  nodeAlpha: Map<string, number>,
  linkAlpha: Map<string, number>,
  clock: { current: number },
): boolean {
  const now = performance.now();
  const dt = clock.current === 0 ? 16 : Math.min(48, now - clock.current);
  clock.current = now;
  const step = 1 - Math.exp(-dt / FADE_TAU);
  const neighbors = hoverId ? neighborIds(links, hoverId) : null;
  let moving = false;
  const seenNodes = new Set<string>();
  for (const node of nodes) {
    seenNodes.add(node.id);
    const near = !hoverId || node.id === hoverId || neighbors!.has(node.id);
    const target = near ? 1 : node.id === selectedId ? SELECTED_DIM_ALPHA : DIM_ALPHA;
    moving = easeToward(nodeAlpha, node.id, target, step) || moving;
  }
  for (const id of nodeAlpha.keys()) if (!seenNodes.has(id)) nodeAlpha.delete(id);
  const seenLinks = new Set<string>();
  for (const link of links) {
    const key = linkKey(link);
    seenLinks.add(key);
    const lit = !neighbors || (neighbors.has(endpointId(link.source)) && neighbors.has(endpointId(link.target)));
    moving = easeToward(linkAlpha, key, lit ? 1 : 0, step) || moving;
  }
  for (const key of linkAlpha.keys()) if (!seenLinks.has(key)) linkAlpha.delete(key);
  return moving;
}

function easeToward(values: Map<string, number>, key: string, target: number, step: number): boolean {
  const current = values.get(key) ?? 1;
  const next = current + (target - current) * step;
  if (Math.abs(next - target) <= FADE_SNAP) {
    values.set(key, target);
    return false;
  }
  values.set(key, next);
  return true;
}

type LiveForce = {
  distance?: (fn: (link: SimLink) => number) => void;
  strength?: (value?: Strength) => Strength;
};

function asForce(force: unknown): LiveForce | undefined {
  return force as LiveForce | undefined;
}

function putForce(graph: ForceGraphMethods, name: string, force: object | null) {
  graph.d3Force(name, force as never);
}

function forceLabelSpread(): { (alpha: number): void; initialize: (nodes: DrawNode[]) => void } {
  let nodes: DrawNode[] = [];
  const force = (alpha: number) => {
    const labels = nodes.filter((node) => node.entityType === "label" && node.x != null && node.y != null);
    for (let i = 0; i < labels.length; i++) {
      for (let j = i + 1; j < labels.length; j++) {
        const a = labels[i];
        const b = labels[j];
        if (!a || !b) continue;
        let dx = (b.x ?? 0) - (a.x ?? 0);
        let dy = (b.y ?? 0) - (a.y ?? 0);
        const dist = Math.hypot(dx, dy) || 0.01;
        if (dist >= LABEL_REACH) continue;
        const push = ((LABEL_REACH - dist) / LABEL_REACH) * LABEL_PUSH * alpha;
        dx /= dist;
        dy /= dist;
        if (a.fx == null) {
          a.vx = (a.vx ?? 0) - dx * push;
          a.vy = (a.vy ?? 0) - dy * push;
        }
        if (b.fx == null) {
          b.vx = (b.vx ?? 0) + dx * push;
          b.vy = (b.vy ?? 0) + dy * push;
        }
      }
    }
  };
  force.initialize = (next: DrawNode[]) => {
    nodes = next;
  };
  return force;
}

function appendPayload(base: GraphPayload, extra: GraphPayload): GraphPayload {
  const nodes = new Map(base.nodes.map((node) => [node.id, node]));
  for (const node of extra.nodes) if (!nodes.has(node.id)) nodes.set(node.id, node);
  const links = [...base.links];
  const seen = new Set(base.links.map(graphLinkKey));
  for (const link of extra.links) {
    const id = graphLinkKey(link);
    if (seen.has(id)) continue;
    seen.add(id);
    links.push(link);
  }
  return { nodes: [...nodes.values()], links };
}

function mergePayload(base: GraphPayload | null, extra: GraphPayload): GraphPayload | null {
  if (!base) return null;
  if (extra.nodes.length === 0 && extra.links.length === 0) return base;
  const nodes = new Map(base.nodes.map((node) => [node.id, node]));
  for (const node of extra.nodes) if (!nodes.has(node.id)) nodes.set(node.id, node);
  const links = [...base.links];
  const seen = new Set(base.links.map(graphLinkKey));
  for (const link of extra.links) {
    const id = graphLinkKey(link);
    if (seen.has(id) || !nodes.has(link.source) || !nodes.has(link.target)) continue;
    seen.add(id);
    links.push(link);
  }
  return { nodes: [...nodes.values()], links };
}

function graphLinkKey(link: GraphLink): string {
  return `${link.kind}|${link.source}|${link.target}`;
}

function expandSpent(growth: GraphGrowth, payload: GraphPayload | null, id: string): boolean {
  if (growth.exhausted.has(id)) return true;
  return payload?.closedSeeds?.includes(id) ?? false;
}

function expandTip(spent: boolean): string {
  return spent ? "Nothing to expand" : "Show closest neighbors";
}

function ExpandIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M13.2 4H20V10.8H18.3V6.6L13.6 11.3L12.2 9.9L16.9 5.6H13.2Z" />
      <path d="M10.8 20H4V13.2H5.7V17.4L10.4 12.7L11.8 14.1L7.1 18.4H10.8Z" />
    </svg>
  );
}

function linkDistance(link: SimLink, layout: GraphLayout, related = false): number {
  if (layout === "proximity") return proximityDistance(link, related);
  if (link.kind === "SIMILAR" && link.score) return Math.max(40, 150 / link.score);
  return 46;
}

function proximityDistance(link: { kind: GraphLink["kind"]; score?: number }, related = false): number {
  if (link.kind === "SIMILAR" && link.score) {
    const distance = 36 + 200 * Math.exp(-link.score / 5);
    return related ? distance * RELATED_DISTANCE_SCALE : distance;
  }
  if (link.kind === "ISSUED" || link.kind === "SUBLABEL_OF") return 42;
  if (link.kind === "ALIAS_OF" || link.kind === "MEMBER_OF") return 36;
  return 120;
}

function proximityStrength(link: SimLink): number {
  if (link.kind === "SIMILAR") return 1;
  if (link.kind === "ISSUED" || link.kind === "SUBLABEL_OF") return 0.5;
  if (link.kind === "ALIAS_OF" || link.kind === "MEMBER_OF") return 0.55;
  return 0.05;
}

function writeStrength(force: LiveForce | undefined, value: Strength | null) {
  if (value == null) return;
  force?.strength?.(value);
}

function chooseLabels(
  nodes: DrawNode[],
  hoverId: string | null,
  selectedId: string | null,
  scale: number,
  context: CanvasRenderingContext2D,
): Set<string> {
  const fontSize = LABEL_FONT / Math.max(scale, 0.01);
  context.font = `${fontSize}px sans-serif`;
  const pad = 3 / Math.max(scale, 0.01);
  const shown = new Set<string>();
  const boxes: Box[] = [];
  const ranked = [...nodes].sort((a, b) => labelRank(b, hoverId, selectedId) - labelRank(a, hoverId, selectedId));
  for (const node of ranked) {
    if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
    const pinned = node.id === hoverId || node.id === selectedId;
    const must = pinned || (node.seed && !hoverId);
    const width = Math.max(context.measureText(node.name).width, node.name.length * fontSize * 0.5);
    const height = fontSize * 1.15;
    const radius = node.seed ? 8 : 5;
    const box = { x: (node.x ?? 0) + radius + LABEL_GAP, y: (node.y ?? 0) - height / 2, w: width, h: height };
    if (must || !boxes.some((other) => overlaps(box, other, pad))) {
      shown.add(node.id);
      boxes.push(box);
    }
  }
  return shown;
}

function labelRank(node: DrawNode, hoverId: string | null, selectedId: string | null): number {
  if (node.id === hoverId) return 3;
  if (node.id === selectedId) return 2;
  if (node.seed) return 1;
  return 0;
}

function overlaps(a: Box, b: Box, pad: number): boolean {
  return a.x - pad < b.x + b.w && a.x + a.w + pad > b.x && a.y - pad < b.y + b.h && a.y + a.h + pad > b.y;
}

function menuHeight(seedAction: boolean, replaceAction: boolean, exploreAction: boolean, startPathAction: boolean): number {
  const items = 1 + (exploreAction ? 1 : 0) + (seedAction ? 1 : 0) + (replaceAction ? 1 : 0) + (startPathAction ? 1 : 0);
  return items * 32;
}

function menuPosition(x: number, y: number, height = 64) {
  const width = 196;
  const margin = 8;
  return {
    left: Math.max(margin, Math.min(x, window.innerWidth - width - margin)),
    top: Math.max(margin, Math.min(y, window.innerHeight - height - margin)),
  };
}

function GearIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

const EMPTY_IDS = new Set<string>();

function playingNodeIds(
  session: { releaseId: number | null; artists: { id: number | null }[]; anchor?: string | null },
  links: SimLink[],
): Set<string> {
  const ids = new Set<string>();
  // The entity whose play button started the queue, so a label or artist still glows when its release is not drawn.
  if (session.anchor) ids.add(session.anchor);
  // Track artists, not every artist on the release, so a compilation only lights the current track.
  for (const artist of session.artists) if (artist.id != null) ids.add(`artist:${artist.id}`);
  if (session.releaseId == null) return ids;
  const release = `release:${session.releaseId}`;
  ids.add(release);
  for (const link of links) {
    if (link.kind !== "ISSUED") continue;
    const source = endpointId(link.source);
    const target = endpointId(link.target);
    if (source === release && target.startsWith("label:")) ids.add(target);
    else if (target === release && source.startsWith("label:")) ids.add(source);
  }
  return ids;
}

function linkCarries(link: SimLink, play: { release: string; artists: Set<string> }): boolean {
  const source = endpointId(link.source);
  const target = endpointId(link.target);
  const other = source === play.release ? target : target === play.release ? source : null;
  if (!other || (play.artists.size > 0 && !play.artists.has(other))) return false;
  return link.kind === "PRIMARY_ON" || link.kind === "APPEARS_ON" || link.kind === "REMIXED";
}

type Aura = {
  presence: number;
  breath: number;
  drift: number;
  travel: number;
  edge: number;
  glow: number;
  running: boolean;
  active: boolean;
  edgeOn: boolean;
  glowOn: boolean;
  breathOrigin: number;
  driftOrigin: number;
  travelOrigin: number;
  last: number;
};

function alignPhase(value: number, now: number, period: number): number {
  const sine = Math.min(1, Math.max(-1, value * 2 - 1));
  const theta = Math.asin(sine);
  return now - ((theta + Math.PI / 2) / (Math.PI * 2)) * period;
}

function setAuraIntent(aura: Aura, active: boolean, running: boolean, edgeOn: boolean, glowOn: boolean, now: number) {
  if (running && !aura.running) {
    aura.breathOrigin = alignPhase(aura.breath, now, BREATH_MS);
    aura.driftOrigin = alignPhase(aura.drift, now, BREATH_MS * 1.7);
    aura.travelOrigin = now - aura.travel * PULSE_MS;
  }
  aura.active = active;
  aura.running = running;
  aura.edgeOn = edgeOn;
  aura.glowOn = glowOn;
}

function easeAura(current: number, target: number, dt: number, tau: number): number {
  const next = current + (target - current) * (1 - Math.exp(-dt / tau));
  return Math.abs(next - target) < 0.004 ? target : next;
}

function stepAura(aura: Aura, now: number) {
  const dt = aura.last === 0 ? 16 : Math.min(48, Math.max(0, now - aura.last));
  aura.last = now;
  aura.presence = easeAura(aura.presence, aura.active ? 1 : 0, dt, AURA_FADE_TAU);
  aura.edge = easeAura(aura.edge, aura.edgeOn ? 1 : 0, dt, AURA_FADE_TAU);
  aura.glow = easeAura(aura.glow, aura.glowOn ? 1 : 0, dt, AURA_FADE_TAU);
  if (aura.running) {
    aura.breath = 0.5 + 0.5 * Math.sin(((now - aura.breathOrigin) / BREATH_MS) * Math.PI * 2 - Math.PI / 2);
    aura.drift = 0.5 + 0.5 * Math.sin(((now - aura.driftOrigin) / (BREATH_MS * 1.7)) * Math.PI * 2 - Math.PI / 2);
    aura.travel = ((now - aura.travelOrigin) % PULSE_MS) / PULSE_MS;
    return;
  }
  aura.breath = easeAura(aura.breath, 0, dt, AURA_SETTLE_TAU);
  aura.drift = easeAura(aura.drift, 0, dt, AURA_SETTLE_TAU);
  if (aura.edge < 0.08) aura.travel = easeAura(aura.travel, 0, dt, AURA_SETTLE_TAU);
}

function auraBusy(aura: Aura): boolean {
  if (aura.running) return true;
  if (Math.abs(aura.presence - (aura.active ? 1 : 0)) > 0.015) return true;
  if (Math.abs(aura.glow - (aura.glowOn ? 1 : 0)) > 0.015) return true;
  return aura.breath > 0.015 || aura.drift > 0.015 || aura.travel > 0.015 || aura.edge > 0.015;
}

function paintEdgePulse(link: SimLink, context: CanvasRenderingContext2D, scale: number, aura: Aura, palette: ThemePalette) {
  const source = typeof link.source === "string" ? null : link.source;
  const target = typeof link.target === "string" ? null : link.target;
  if (!source || !target || source.x == null || source.y == null || target.x == null || target.y == null) return;
  if (source.x === target.x && source.y === target.y) return;
  const peak = -0.08 + aura.travel * 1.16;
  const life = Math.sin(aura.travel * Math.PI) * aura.edge * aura.presence;
  if (life < 0.02) return;
  const from = nodeColor(palette, source.entityType);
  const to = nodeColor(palette, target.entityType);
  const safe = Math.max(scale, 0.01);
  const steps = 36;
  for (let i = 0; i <= steps; i += 1) {
    const u = i / steps;
    const delta = u - peak;
    const spread = delta < 0 ? 0.32 : 0.14;
    const amount = Math.exp(-0.5 * (delta / spread) ** 2) * life;
    if (amount < 0.06) continue;
    const x = source.x + (target.x - source.x) * u;
    const y = source.y + (target.y - source.y) * u;
    const reach = (12 + amount * 16) / safe;
    fillAura(context, x, y, reach * 0.15, reach, mixHex(from, to, u), amount * 0.045);
  }
}

function paintNodeAura(context: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string, alpha: number, aura: Aura) {
  const veil = aura.glow;
  if (veil < 0.012) return;
  const breath = aura.breath;
  const drift = aura.drift;
  const now = performance.now();
  context.save();
  context.globalAlpha = alpha;
  // The filled disc is covered by the node. What remains is the blur spilling past its edge.
  context.shadowColor = rgba(color, 0.95);
  context.shadowBlur = veil * (16 + breath * 38);
  context.fillStyle = rgba(color, veil * (0.28 + breath * 0.2));
  context.beginPath();
  context.arc(x, y, radius * 0.78, 0, Math.PI * 2);
  context.fill();
  context.restore();
  const ox = Math.sin((now - aura.breathOrigin) / 4200) * 0.7 * breath;
  const oy = Math.sin((now - aura.breathOrigin) / 3500) * 0.6 * breath;
  fillAura(context, x + ox, y + oy, radius * 0.5, radius + veil * (4 + breath * 9), color, alpha * veil * (0.18 + breath * 0.1));
  fillAura(context, x - ox, y - oy, radius * 0.85, radius + veil * (11 + drift * 16), color, alpha * veil * (0.07 + drift * 0.05));
}

function fillAura(context: CanvasRenderingContext2D, x: number, y: number, inner: number, outer: number, color: string, amount: number) {
  if (outer <= inner + 0.2) return;
  const gradient = context.createRadialGradient(x, y, Math.max(0, inner), x, y, outer);
  gradient.addColorStop(0, rgba(color, amount));
  gradient.addColorStop(0.32, rgba(color, amount * 0.5));
  gradient.addColorStop(0.68, rgba(color, amount * 0.14));
  gradient.addColorStop(1, rgba(color, 0));
  context.fillStyle = gradient;
  context.beginPath();
  context.arc(x, y, outer, 0, Math.PI * 2);
  context.fill();
}

function rgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function rgba(hex: string, alpha: number): string {
  const [r, g, b] = rgb(hex);
  return `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
}

function mixHex(from: string, to: string, t: number): string {
  const [ar, ag, ab] = rgb(from);
  const [br, bg, bb] = rgb(to);
  const u = Math.min(1, Math.max(0, t));
  const hex = (channel: number) => Math.round(channel).toString(16).padStart(2, "0");
  return `#${hex(ar + (br - ar) * u)}${hex(ag + (bg - ag) * u)}${hex(ab + (bb - ab) * u)}`;
}

function nodeColor(palette: ThemePalette, type: string): string {
  if (type === "artist" || type === "label" || type === "release") return palette.nodes[type];
  return palette.nodes.fallback;
}

function drawNode(
  node: DrawNode,
  context: CanvasRenderingContext2D,
  scale: number,
  selected: boolean,
  hovered: boolean,
  alpha: number,
  playing: boolean,
  aura: Aura,
  palette: ThemePalette,
) {
  const x = node.x ?? 0;
  const y = node.y ?? 0;
  const radius = node.seed ? 8 : 5;
  const color = nodeColor(palette, node.entityType);
  context.save();
  if (playing) paintNodeAura(context, x, y, radius, color, alpha, aura);
  context.globalAlpha = alpha;
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.fillStyle = color;
  context.fill();
  if (selected || hovered) {
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.lineWidth = 2 / scale;
    // A selected node keeps the solid ring. Hover is the same ring, faded, so it reads apart from its neighbors.
    context.strokeStyle = selected ? palette.fg : rgba(palette.fg, HOVER_RING_ALPHA);
    context.stroke();
  }
  context.restore();
}

function drawLabel(node: DrawNode, context: CanvasRenderingContext2D, scale: number, alpha: number, fg: string) {
  const x = node.x;
  const y = node.y;
  if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const radius = node.seed ? 8 : 5;
  context.save();
  context.globalAlpha = alpha;
  const fontSize = LABEL_FONT / scale;
  context.font = `${fontSize}px sans-serif`;
  context.fillStyle = fg;
  context.textAlign = "left";
  context.textBaseline = "middle";
  context.fillText(node.name, x + radius + LABEL_GAP, y);
  context.restore();
}
