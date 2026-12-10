import { forceCollide, forceRadial } from "d3-force";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import ForceGraph2D, { type ForceGraphMethods } from "react-force-graph-2d";
import { ThinkingOrb } from "thinking-orbs";
import { api } from "./api";
import { bitmapOf, bitmapSlow, requestBitmap, revealActive, revealAmount, subscribeBitmaps } from "./bitmaps";
import { isImagePending, onImages, reportBrokenImage, requestImages, subscribeImagePending } from "./images";
import { EMPTY_GROWTH, type GraphGrowth } from "./cache";
import { orbGravity } from "./cursor";
import { DEFAULT_NODE_CAP, MAX_NODE_CAP, MIN_NODE_CAP } from "../../shared/constants";
import type { EntityType, ExploreMode, GraphLink, GraphNode, GraphPayload } from "../../shared/types";
import { DEFAULT_SHOW, SHOW_FIELDS, SHOW_PREF, mergeGraph, parseShow, serializeShow, showGraph, withoutNodes, type GraphShow, type ShownLink } from "./showGraph";
import { openSeedChain, pointPastNeighbor, proximityCenterStrength } from "./proximity";
import { ringRadii, ringRadius, scatterRings, seatRingNode, setOnRing } from "./rings";
import { usePref } from "./prefs";
import { EntityPlayButton } from "./EntityPlay";
import { PATH_SOURCE, usePlayer } from "./player";
import { NodeContextMenu, placeNodeMenu, type NodeMenuState } from "./nodeMenu";
import { Popover } from "./Popover";
import { onOpenGraphSettings } from "./graphSettings";
import { THEME_MOTION_MS, readLivePalette, useTheme, type ThemePalette } from "./theme";

type DrawNode = GraphNode & { x?: number; y?: number; vx?: number; vy?: number; fx?: number; fy?: number };
type Shape = {
  from: number;
  to: number;
  start: number;
  liftFrom: number;
  liftTo: number;
  liftStart: number;
};

type SimLink = {
  source: string | DrawNode;
  target: string | DrawNode;
  kind: GraphLink["kind"];
  score?: number;
  note?: string;
};

type SimGraph = { nodes: DrawNode[]; links: SimLink[] };
type PlainGraph = { nodes: GraphNode[]; links: ShownLink[] };
type ExploreLayout = "proximity" | "rings";
type GraphLayout = ExploreLayout | "path";
type Strength = number | ((...args: never[]) => number);

type HoldMenu = {
  pointerId: number;
  x: number;
  y: number;
  node: DrawNode;
  timer: number;
};

type Box = { x: number; y: number; w: number; h: number };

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
// Neighboring proximity seeds sit this far apart on a circle.
const SEED_GAP = 200;
// Arc spacing for a seed's own nodes. Just past the collide diameter.
const FAN_GAP = 34;
// Related peers sit a little farther out than the raw similarity curve.
const RELATED_DISTANCE_SCALE = 1.25;
// How hard two labels push apart. The reach is each label's release cloud plus a gap,
// so one label's releases are not still sitting on the other label.
const LABEL_PUSH = 14;
const LABEL_CLOUD_GAP = 28;
// Related artists share a few releases, so seating packs them a few degrees apart.
// A wider collide opens that ring only. Releases stay at the fan gap.
const RELATED_ARTIST_COLLIDE = 28;
const EXPAND_BATCH = 8;
const DIM_ALPHA = 0.14;
const SELECTED_DIM_ALPHA = 0.32;
// The hover ring matches the selected stroke, drawn at a fraction of its opacity.
const HOVER_RING_ALPHA = 0.45;
const LABEL_FONT = 11;
// Screen pixels. Subtext wraps inside this width and stops at two lines.
const LABEL_SUB_WIDTH = 168;
const LABEL_SUB_LINES = 2;
const LAYOUT_PREF = "dis-graph-layout";
const DEFAULT_LAYOUT: ExploreLayout = "proximity";
const FADE_TAU = 110;
const FADE_SNAP = 0.02;
const EMPTY_GRAPH: GraphPayload = { nodes: [], links: [] };
const PLAY_BUTTON = 22;
// Graph units. The play button sits this far off the node, matching the label.
const LABEL_GAP = 4;
// Hover hit circle, in graph units. Larger than the visible node so the pointer can
// reach the play button without dropping the node.
const NODE_HIT = 12;
const IMAGES_PREF = "dis-graph-images";
const IMAGE_DISC = 7;
const IMAGE_SEED = 11;
const SQUARE_GROW = 1.35;
const HOVER_MIN_PX = 36;
// Screen pixels. A white gap, then the type color, both outside the photo.
const IMAGE_HAIRLINE = 1.25;
const IMAGE_HALO = 3.5;
const MORPH_MS = 180;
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
  onHighlight,
  nodeCap,
  onNodeCapChange,
  onSelect,
  onToggleSeed,
  onReplaceSeed,
  onSetStop,
  seedCount = 0,
  onExploreNode,
  onStartPath,
  onRemoveNode,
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
  onHighlight?: (id: string | null) => void;
  nodeCap: number;
  onNodeCapChange: (value: number) => void;
  onSelect: (type: DrawNode["entityType"], id: number) => void;
  onToggleSeed?: (node: { entityType: EntityType; discogsId: number; name: string; seed: boolean }) => void;
  onReplaceSeed?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onSetStop?: (node: { entityType: EntityType; discogsId: number; name: string }, index: 0 | 1) => void;
  seedCount?: number;
  onExploreNode?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onStartPath?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onRemoveNode?: (node: { entityType: EntityType; discogsId: number; name: string; seed: boolean }) => void;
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
  const revealSettings = useRef(false);
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<NodeMenuState | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [show, setShow] = usePref<GraphShow>(SHOW_PREF, DEFAULT_SHOW, parseShow, serializeShow);
  const [imagesOn, setImagesOn] = usePref(IMAGES_PREF, true, parseImages, (value) => String(value));
  const [exploreLayout, setExploreLayout] = usePref<ExploreLayout>(LAYOUT_PREF, DEFAULT_LAYOUT, parseLayout, (value) => value);
  const [fading, setFading] = useState(false);
  const [picturing, setPicturing] = useState(false);
  const pictureRef = useRef(false);
  const [auraMoving, setAuraMoving] = useState(false);
  const auraMovingRef = useRef(false);
  const session = usePlayer().session;
  const nowPlaying = useRef<{ nodes: Set<string>; link: { hopIndex: number } | null; links: SimLink[] }>({
    nodes: new Set(),
    link: null,
    links: [],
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
  const shapes = useRef(new Map<string, Shape>());
  const knownThumbs = useRef(new Map<string, string | null>());
  const resetSettings = useCallback(() => {
    setShow(DEFAULT_SHOW);
    setImagesOn(true);
    if (layout !== "path") setExploreLayout(DEFAULT_LAYOUT);
    if (showNodeCap) onNodeCapChange(DEFAULT_NODE_CAP);
  }, [layout, onNodeCapChange, setExploreLayout, setImagesOn, setShow, showNodeCap]);

  useEffect(() => {
    return onOpenGraphSettings(() => {
      setOpen((current) => {
        if (current) revealOpenSettings(settingsRef.current);
        else revealSettings.current = true;
        return true;
      });
    });
  }, []);

  useLayoutEffect(() => {
    if (!open || !revealSettings.current) return;
    revealSettings.current = false;
    revealOpenSettings(settingsRef.current);
  }, [open]);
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
  // Last hovered label while its subtext eases out after the pointer leaves.
  const subNodeId = useRef<string | null>(null);
  const subAlpha = useRef(0);
  // List hover, when that entity is actually drawn. Graph pointer hover still wins.
  const listedHover = useRef<string | null>(null);
  const highlightReport = useRef(onHighlight);
  highlightReport.current = onHighlight;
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
  const subClock = useRef(0);
  const fadingRef = useRef(false);
  const activeLayout: GraphLayout = layout === "path" ? "path" : exploreLayout;
  const layoutRef = useRef(activeLayout);
  layoutRef.current = activeLayout;
  // The path playlist pulses the hop for the current row. Play on an entity uses the node glow.
  const pathPlaylist = activeLayout === "path" && session?.source === PATH_SOURCE;
  const pathHop = pathPlaylist && session ? session.queue[session.index]?.hopIndex : undefined;
  const linkActive = pathHop != null;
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
  if (linkActive && pathHop != null) nowPlaying.current.link = { hopIndex: pathHop };
  else if (activeLayout !== "path" || aura.current.edge < 0.015) nowPlaying.current.link = null;

  const extra = layout !== "path" ? growth.extra : EMPTY_GRAPH;
  const shown = useMemo(() => mergeGraph(payload, extra), [payload, extra]);
  const projected = useMemo(() => {
    if (layout === "path") return { nodes: shown?.nodes ?? [], links: shown?.links ?? [] };
    // Removed nodes stay in the payload so expand will not fetch them again.
    // showGraph then drops anyone left with no path to a seed.
    return showGraph(withoutNodes(shown, growth.removed), show);
  }, [shown, show, layout, growth.removed]);
  const data = useMemo(() => {
    const signature = activeLayout === "path" ? orderedSignature(projected) : graphSignature(projected);
    const store = graphStore.current;
    const layoutChanged = store.layout !== activeLayout;
    if (signature === store.signature && !layoutChanged) {
      for (const node of projected.nodes) {
        const cached = store.cache.get(node.id);
        if (cached) {
          cached.year = node.year ?? cached.year;
          if (node.thumbUrl) cached.thumbUrl = node.thumbUrl;
        }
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
  nowPlaying.current.links = data.links;
  if (nodeActive && session) nowPlaying.current.nodes = playingNodeIds(session, data.links);
  else if (aura.current.glow < 0.015) nowPlaying.current.nodes = EMPTY_IDS;

  const ready = size.width > 0 && size.height > 0;

  useEffect(() => {
    if (auraLive || auraMoving) ref.current?.resumeAnimation();
  }, [auraLive, auraMoving]);

  useEffect(() => {
    ref.current?.resumeAnimation();
  }, [imagesOn]);

  useEffect(() => subscribeBitmaps(() => ref.current?.resumeAnimation()), []);

  useEffect(() => subscribeImagePending(() => ref.current?.resumeAnimation()), []);

  useEffect(() => {
    return onImages((items) => {
      let changed = false;
      for (const item of items) {
        const id = `${item.type}:${item.id}`;
        if (item.status === "pending" || item.status === "limited") continue;
        if (item.status !== "ready") {
          if (knownThumbs.current.get(id) !== null) changed = true;
          knownThumbs.current.set(id, null);
          continue;
        }
        const url = item.thumbUrl ?? item.imageUrl;
        knownThumbs.current.set(id, url);
        const node = graphStore.current.cache.get(id);
        if (node && url) node.thumbUrl = url;
        changed = true;
      }
      if (changed) ref.current?.resumeAnimation();
    });
  }, []);

  useEffect(() => {
    if (!imagesOn || data.nodes.length === 0) return;
    const nodes = graphImageNodes(data.nodes, knownThumbs.current);
    if (nodes.length === 0) return;
    const controller = new AbortController();
    void requestImages(nodes, controller.signal, true);
    return () => controller.abort();
  }, [data.nodes, imagesOn]);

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
    putForce(graph, "align", null);
    if (activeLayout === "path") return;
    // Rings hold their circle with a radial force. The link spring stays weak so a drag
    // can move a node; the radial force brings it back onto the ring afterward.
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
      putForce(
        graph,
        "collide",
        forceCollide<DrawNode>((node) => (related && !node.seed && node.entityType === "artist" ? RELATED_ARTIST_COLLIDE : 14)),
      );
    } else {
      // Similarity holds its rest length. Issued records and sublabels sit on their label; a credit only draws that clump toward the artist.
      // Rest lengths are longer than the collide diameter, so this only breaks up a pile, such as many artists on one seed.
      // Center only slides the cloud's midpoint to the origin. A lighter charge keeps an outer fan from inflating into one big ring.
      // A seed with one neighbor, and that neighbor's one neighbor, is the exception: the seed is already
      // pinned, and centering the two free nodes lays them on opposite sides of it. The edges then overlap.
      writeStrength(linkForce, ((link: SimLink) => proximityStrength(link)) as Strength);
      writeStrength(chargeForce, -12);
      writeStrength(centerForce, proximityCenterStrength(data.nodes, data.links));
      putForce(graph, "radial", null);
      putForce(graph, "collide", forceCollide<DrawNode>(14));
      // A pairwise push between labels only. A stronger charge on every node would also
      // peel releases off the label they were issued by.
      putForce(graph, "labelSpread", forceLabelSpread(data.links));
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
      const hover = hoverRef.current;
      // Pathfinder keeps every node solid. Hover still grows the node into a square.
      const highlight = activeLayout === "path" ? null : hover;
      const now = performance.now();
      const morphing = advanceShapes(data.nodes, imagesOn, hover, selectedId, shapes.current, now);
      const fadingHover = easeHover(data.nodes, data.links, highlight, selectedId, nodeAlpha.current, linkAlpha.current, fadeClock);
      // Subtext follows pointer hover in every layout, including pathfinder.
      if (hover) subNodeId.current = hover;
      const subMoving = easeRef(subAlpha, hover ? 1 : 0, subClock);
      const moving = fadingHover || morphing || subMoving;
      const picturingNow = imagesOn && pictureBusy(data.nodes, knownThumbs.current);
      if (picturingNow !== pictureRef.current) {
        pictureRef.current = picturingNow;
        setPicturing(picturingNow);
      }
      labelIds.current = activeLayout === "path" ? null : chooseLabels(data.nodes, data.links, highlight, selectedId, scale, context, imagesOn);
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
    [activeLayout, data.nodes, data.links, imagesOn, selectedId],
  );

  const paintNode = useCallback(
    (node: DrawNode, context: CanvasRenderingContext2D, scale: number) => {
      const alpha = nodeAlpha.current.get(node.id) ?? 1;
      const hovered = activeLayout !== "path" && hoverRef.current === node.id;
      const now = performance.now();
      const progress = imagesOn ? shapeNow(shapes.current, node.id, now) : 0;
      const lift = imagesOn ? liftNow(shapes.current, node.id, now) : 0;
      const url = thumbUrlOf(node, knownThumbs.current);
      const knownMiss = knownThumbs.current.has(node.id) && knownThumbs.current.get(node.id) == null;
      let bitmap: HTMLImageElement | null = null;
      let waiting = false;
      let reveal = 1;
      if (imagesOn && url) {
        const hit = bitmapOf(url);
        if (hit instanceof HTMLImageElement) {
          bitmap = hit;
          reveal = revealAmount(url, now);
        } else if (hit === "error") {
          if (!brokenUrls.has(url)) {
            brokenUrls.add(url);
            reportBrokenImage(node.entityType, node.discogsId, url);
            knownThumbs.current.set(node.id, null);
          }
        } else if (!bitmapSlow(url, now)) {
          requestBitmap(url);
          waiting = true;
        }
      } else if (imagesOn && !knownMiss && isImagePending(node.entityType, node.discogsId)) {
        waiting = true;
      }
      drawNode(node, context, scale, node.id === selectedId, hovered, alpha, nowPlaying.current.nodes.has(node.id), aura.current, paletteRef.current, imagesOn, progress, lift, bitmap, waiting, reveal, now);
    },
    [activeLayout, imagesOn, selectedId],
  );

  const paintLabels = useCallback(
    (context: CanvasRenderingContext2D, scale: number) => {
      const ids = labelIds.current;
      const hover = hoverRef.current;
      // Keep the fading subtext's node on top after the pointer leaves.
      const frontId = hover ?? (subAlpha.current > 0.02 ? subNodeId.current : null);
      const highlighted = ids != null && hover && activeLayout !== "path" ? neighborIds(data.links, hover) : null;
      const labeled = data.nodes.filter((node) => ids == null || ids.has(node.id));
      if (frontId && !labeled.some((node) => node.id === frontId)) {
        const front = data.nodes.find((node) => node.id === frontId);
        if (front) labeled.push(front);
      }
      // Names under the front node paint first. The disc is redrawn, then its label,
      // so a grown hover square is not covered by a neighbor's name.
      labeled.sort((a, b) => labelRank(a, frontId, selectedId, highlighted) - labelRank(b, frontId, selectedId, highlighted));
      const under = frontId ? labeled.filter((node) => node.id !== frontId) : labeled;
      const front = frontId ? labeled.find((node) => node.id === frontId) : null;
      const palette = paletteRef.current;
      for (const node of under) {
        const now = performance.now();
        const progress = imagesOn ? shapeNow(shapes.current, node.id, now) : 0;
        const lift = imagesOn ? liftNow(shapes.current, node.id, now) : 0;
        drawLabel(node, context, scale, nodeAlpha.current.get(node.id) ?? 1, 0, palette.fg, palette.bg, outerHalf(node, imagesOn, progress, lift, scale));
      }
      if (front) {
        paintNode(front, context, scale);
        const now = performance.now();
        const progress = imagesOn ? shapeNow(shapes.current, front.id, now) : 0;
        const lift = imagesOn ? liftNow(shapes.current, front.id, now) : 0;
        const showSub = front.id === subNodeId.current ? subAlpha.current : 0;
        drawLabel(
          front,
          context,
          scale,
          nodeAlpha.current.get(front.id) ?? 1,
          showSub,
          palette.fg,
          palette.bg,
          outerHalf(front, imagesOn, progress, lift, scale),
        );
      }
    },
    [activeLayout, data.links, data.nodes, imagesOn, paintNode, selectedId],
  );

  useEffect(() => {
    hoverRef.current = null;
    subNodeId.current = null;
    subAlpha.current = 0;
    subClock.current = 0;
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
      const zoom = graph.zoom();
      const now = performance.now();
      const progress = imagesOn ? shapeNow(shapes.current, node.id, now) : 0;
      const lift = imagesOn ? liftNow(shapes.current, node.id, now) : 0;
      const radius = outerHalf(node, imagesOn, progress, lift, zoom) * zoom;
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
  }, [hoverNode, imagesOn]);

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

  // The expanded image, its buttons, and the gap between them. A neighbor underneath
  // that square must not take the pointer while it is still on this region.
  function coverUnderPointer(clientX: number, clientY: number): DrawNode | null {
    if (!imagesOn) return null;
    const id = hoverRef.current;
    const node = id ? graphStore.current.cache.get(id) : undefined;
    const graph = ref.current;
    const canvas = frameRef.current?.querySelector("canvas");
    if (!node || !graph || !canvas) return null;
    const zoom = Math.max(graph.zoom(), 0.01);
    const cover = hoverCover(node, zoom, layoutRef.current !== "path");
    if (!cover) return null;
    const origin = canvas.getBoundingClientRect();
    const point = graph.graph2ScreenCoords(node.x ?? 0, node.y ?? 0);
    const dx = (clientX - origin.left - point.x) / zoom;
    const dy = (clientY - origin.top - point.y) / zoom;
    return coversPoint(cover, dx, dy) ? node : null;
  }

  function pointerHitsNode(clientX: number, clientY: number, node: DrawNode): boolean {
    if (coverUnderPointer(clientX, clientY)?.id === node.id) return true;
    const graph = ref.current;
    const canvas = frameRef.current?.querySelector("canvas");
    if (!graph || !canvas) return false;
    const dist = pointerDist(clientX, clientY, node, canvas.getBoundingClientRect());
    if (dist == null) return false;
    const reach = hitReach(node, graph.zoom(), imagesOn, shapes.current, hoverRef.current, selectedId);
    return dist <= reach * reach;
  }

  // The hovered image wins across its square and the buttons. Otherwise the closest
  // node whose hit circle contains the pointer, matching the canvas hit test on a tie.
  function nodeUnderPointer(clientX: number, clientY: number): DrawNode | null {
    const covered = coverUnderPointer(clientX, clientY);
    if (covered) return covered;
    const graph = ref.current;
    const canvas = frameRef.current?.querySelector("canvas");
    if (!graph || !canvas) return null;
    const origin = canvas.getBoundingClientRect();
    let best: DrawNode | null = null;
    let bestDist = Infinity;
    const zoom = graph.zoom();
    for (const node of graphStore.current.data.nodes) {
      const dist = pointerDist(clientX, clientY, node, origin);
      const reach = hitReach(node, zoom, imagesOn, shapes.current, hoverRef.current, selectedId);
      if (dist == null || dist > reach * reach || dist >= bestDist) continue;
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
      onGrowth(key, { extra: appendPayload(prior.extra, added), exhausted, removed: prior.removed });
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
    highlightReport.current?.(node.id);
    fadeClock.current = 0;
    subClock.current = 0;
    setFading(true);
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
      subClock.current = 0;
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
    fadeClock.current = 0;
    subClock.current = 0;
    setFading(true);
    highlightReport.current?.(null);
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
    const id = hoverRef.current;
    if (id && !data.nodes.some((node) => node.id === id)) {
      clearHighlight();
      return;
    }
    if (layoutRef.current === "path" || pointerInside.current) return;
    const listed = listedHover.current;
    if (listed && data.nodes.some((node) => node.id === listed)) pinHighlight(listed);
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
    setMenu(
      placeNodeMenu(
        {
          name: node.name,
          seed: node.seed,
          entityType: node.entityType,
          discogsId: node.discogsId,
        },
        clientX,
        clientY,
        {
          seed: onToggleSeed != null,
          replace: onReplaceSeed != null && !node.seed,
          stops: onSetStop != null,
          explore: onExploreNode != null,
          path: onStartPath != null,
          remove: onRemoveNode != null && !node.seed,
        },
      ),
    );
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
            {layout !== "path" && (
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
            )}
            {showNodeCap && (
              <div className="graph-cap-block">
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
                <p className="graph-cap-count">{data.nodes.length} shown</p>
              </div>
            )}
            <label>
              <input type="checkbox" checked={imagesOn} onChange={() => setImagesOn((current) => !current)} />
              <span>Node images</span>
            </label>
            <fieldset>
              <legend>Nodes / connections shown</legend>
              {SHOW_FIELDS.map((field) => {
                const locked = field.parent != null && !show[field.parent];
                return (
                  <label key={field.key} className={field.parent ? "show-nested" : undefined}>
                    <input
                      type="checkbox"
                      checked={show[field.key]}
                      disabled={locked}
                      onChange={() => setShow((current) => ({ ...current, [field.key]: !current[field.key] }))}
                    />
                    <span className={locked ? "is-muted" : undefined}>{field.label}</span>
                  </label>
                );
              })}
            </fieldset>
            <button type="button" className="text-button graph-settings-reset" onClick={resetSettings}>
              Reset to defaults
            </button>
          </Popover>
        </div>
      <div className="graph-frame" ref={frameRef}>
        {loading ? (
          <div className="graph-loading" role="status" aria-label={layout === "path" ? "Searching the catalog" : "Loading the neighborhood"}>
            <ThinkingOrb state={layout === "path" ? "connecting" : "working"} size={64} theme={theme} gravity={orbGravity()} />
          </div>
        ) : !payload || data.nodes.length === 0 ? (
          <div className={`graph-empty${emptyItalic ? " loading-note" : ""}`}>
            <p>{payload && payload.nodes.length > 0 ? "No nodes to show." : emptyMessage}</p>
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
            autoPauseRedraw={!fading && !auraLive && !auraMoving && !blending && !picturing}
            nodeLabel={() => ""}
            linkLabel={(link) => linkPhrase(link as SimLink)}
            linkColor={(link) => linkPaint(link as SimLink, linkPresence(link as SimLink, linkAlpha.current), paletteRef.current.ink)}
            linkWidth={(link) => linkWidth(link as SimLink, linkPresence(link as SimLink, linkAlpha.current))}
            linkCanvasObjectMode={(link) => (playingHop(link as SimLink, nowPlaying.current) ? "after" : undefined)}
            linkCanvasObject={(link, context, scale) => {
              if (playingHop(link as SimLink, nowPlaying.current)) paintEdgePulse(link as SimLink, context, scale, aura.current, paletteRef.current);
            }}
            onNodeClick={(node, event) => {
              if (suppressNodeClick.current) return;
              const drawn = nodeUnderPointer(event.clientX, event.clientY) ?? (node as DrawNode);
              onSelect(drawn.entityType, drawn.discogsId);
            }}
            onNodeRightClick={(node, event) => {
              const drawn = nodeUnderPointer(event.clientX, event.clientY) ?? (node as DrawNode);
              openNodeMenu(drawn, event.clientX, event.clientY);
            }}
            onNodeHover={(node) => {
              if (!pointerInside.current) return;
              // The canvas hit test paints later nodes on top, so a circle under the
              // expanded square can win the pixel. Keep the node that owns that square.
              const covered = coverUnderPointer(pointer.current.x, pointer.current.y);
              if (covered) {
                holdHover(covered);
                return;
              }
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
              const scaleSafe = Math.max(scale, 0.01);
              const live = imagesOn ? shapeNow(shapes.current, drawn.id, performance.now()) : 0;
              const liveLift = imagesOn ? liftNow(shapes.current, drawn.id, performance.now()) : 0;
              const hovered = drawn.id === hoverRef.current;
              const progress = imagesOn && (hovered || drawn.id === selectedId) ? 1 : live;
              const lift = imagesOn && hovered ? 1 : liveLift;
              const radius = outerHalf(drawn, imagesOn, progress, lift, scaleSafe);
              const hit = Math.max(NODE_HIT, progress > 0.001 ? radius * Math.SQRT2 : radius);
              const button = PLAY_BUTTON / scaleSafe;
              const ownerId = hoverRef.current;
              const owner = imagesOn && ownerId && !hovered ? graphStore.current.cache.get(ownerId) : undefined;
              const ownerCover = owner ? hoverCover(owner, scaleSafe, layout !== "path") : null;
              context.save();
              // Drop this node's hit pixels where the expanded image, its buttons, and
              // the gap between them already own the pointer.
              if (ownerCover) {
                context.beginPath();
                context.rect(-1e6, -1e6, 2e6, 2e6);
                traceCover(context, ownerCover);
                context.clip("evenodd");
              }
              context.fillStyle = color;
              context.beginPath();
              if (imagesOn && hovered) {
                const cover = hoverCover(drawn, scaleSafe, layout !== "path");
                if (cover) traceCover(context, cover);
                else context.arc(x, y, hit, 0, Math.PI * 2);
              } else {
                context.arc(x, y, hit, 0, Math.PI * 2);
                // A bridge to the play button, which sits just left of the circle. The button
                // itself is HTML, so the hit area only has to meet its right edge.
                const edge = radius + LABEL_GAP;
                if (edge > hit) context.rect(x - edge, y - button / 2, edge - hit, button);
                // A bridge down to the expand button, which sits just below the circle.
                if (layout !== "path") {
                  const below = edge + button;
                  if (below > hit) context.rect(x - button / 2, y + hit, button, below - hit);
                }
              }
              context.fill();
              context.restore();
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
      <NodeContextMenu
        menu={menu}
        onClose={closeMenu}
        seedCount={seedCount}
        onToggleSeed={onToggleSeed}
        onReplaceSeed={onReplaceSeed}
        onSetStop={onSetStop}
        onExploreNode={onExploreNode}
        onStartPath={onStartPath}
        onRemoveNode={onRemoveNode}
      />
    </>
  );
}

function revealOpenSettings(root: HTMLElement | null) {
  const target = root?.querySelector(".graph-settings-panel") ?? root;
  if (!target) return;
  const box = target.getBoundingClientRect();
  const inView = box.top >= 0 && box.left >= 0 && box.bottom <= window.innerHeight && box.right <= window.innerWidth;
  if (!inView) target.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function parseLayout(raw: string): ExploreLayout | null {
  if (raw === "rings" || raw === "proximity") return raw;
  if (raw === "force") return "proximity";
  return null;
}

function graphSignature(graph: PlainGraph): string {
  const nodes = graph.nodes.map((node) => `${node.id}\0${node.seed ? 1 : 0}\0${node.name}`).sort().join("\n");
  const links = graph.links.map((link) => `${link.kind}\0${link.source}\0${link.target}\0${link.score ?? ""}\0${link.note ?? ""}`).sort().join("\n");
  return `${nodes}\n~\n${links}`;
}

function orderedSignature(graph: PlainGraph): string {
  const nodes = graph.nodes.map((node) => `${node.id}\0${node.seed ? 1 : 0}\0${node.name}`).join("\n");
  const links = graph.links.map((link) => `${link.kind}\0${link.source}\0${link.target}\0${link.score ?? ""}\0${link.note ?? ""}`).join("\n");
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
  // A removed node took a seat with it. The nodes that remain are still where the
  // previous neighborhood settled, which is the wrong plot for this graph.
  let droppedPlaced = false;
  for (const id of cache.keys()) {
    if (live.has(id)) continue;
    const cached = cache.get(id);
    if (cached && Number.isFinite(cached.x) && Number.isFinite(cached.y)) droppedPlaced = true;
    cache.delete(id);
  }
  const previousSeeds = new Set<string>();
  const nodes = graph.nodes.map((node) => {
    const taken = takeNode(node, cache);
    if (taken.wasSeed) previousSeeds.add(node.id);
    return taken.node;
  });
  if (layout === "path") pinPath(nodes);
  else if (layout === "rings") {
    const ringPlaced = nodes.some((node) => !node.seed && Number.isFinite(node.x) && Number.isFinite(node.y));
    // Seat the whole graph when it is new, or when nodes have left. Adding a node
    // to a graph already on screen only places that newcomer, and leaves dragged positions alone.
    if (layoutChanged || !ringPlaced || droppedPlaced) arrange(nodes, graph.links, layout, focus, related);
    else {
      unpinRetiredSeeds(nodes, previousSeeds);
      pinNewSeeds(nodes, previousSeeds, "center");
      placeNewcomers(nodes, graph.links, layout, focus, related);
      dropUnplaced(nodes, graph.links, layout, focus);
    }
  } else if (layoutChanged || !seedsOnCircle(nodes) || droppedPlaced) {
    // Adding a seed used to leave the older ones pinned, so the circle never evened out.
    // A node leaving, as in connections versus related, reseats the neighborhood.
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
  if (node.thumbUrl) existing.thumbUrl = node.thumbUrl;
  if (node.styles !== undefined) existing.styles = node.styles;
  if (node.profile !== undefined) existing.profile = node.profile;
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
  const chain = openSeedChain(nodes, links);
  // Captured before the clump pass, which parks the far node on the spoke in front of the neighbor.
  const seatOuter = chain != null && !hasPoint(chain.outer);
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
  // A label is not tied to an artist seed. It still belongs in that seed's fan, with the releases it issued.
  const seated = new Set<string>();
  for (const group of groups.values()) for (const seat of group.seats) seated.add(seat.node.id);
  const claim = new Map<string, { key: string; hits: number }>();
  for (const [key, group] of groups) {
    if (group.seeds.length !== 1) continue;
    const releaseIds = new Set(group.seats.filter((seat) => seat.node.entityType === "release").map((seat) => seat.node.id));
    for (const node of later) {
      if (node.entityType !== "label" || seated.has(node.id)) continue;
      const hits = issuedReleaseIds(node.id, links).filter((id) => releaseIds.has(id)).length;
      if (hits === 0) continue;
      const current = claim.get(node.id);
      if (!current || hits > current.hits) claim.set(node.id, { key, hits });
    }
  }
  for (const [labelId, picked] of claim) {
    const node = later.find((item) => item.id === labelId);
    const group = groups.get(picked.key);
    const seed = group?.seeds[0];
    if (!node || !group || !seed) continue;
    group.seats.push({ node, link: { source: node.id, target: seed.id, kind: "ISSUED" } });
  }
  const pending = later.filter((node) => !claim.has(node.id));
  for (const group of groups.values()) {
    group.seats.sort((a, b) => a.node.name.localeCompare(b.node.name) || a.node.id.localeCompare(b.node.id));
    if (group.seeds.length === 1) placeFan(group.seats, group.seeds[0], seeds.length === 1, related, links);
    else placeBetween(group.seats, group.seeds);
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  let rest = pending;
  for (let pass = 0; pass < nodes.length && rest.length > 0; pass++) {
    const next: DrawNode[] = [];
    const ready: { node: DrawNode; anchor: DrawNode; link: GraphLink }[] = [];
    for (const node of rest) {
      if (node.entityType === "label") {
        const releases = placedIssuedReleases(node.id, links, byId);
        if (releases.length > 0) {
          const x = releases.reduce((sum, release) => sum + (release.x ?? 0), 0) / releases.length;
          const y = releases.reduce((sum, release) => sum + (release.y ?? 0), 0) / releases.length;
          setStill(node, x, y);
          continue;
        }
      }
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
  // The clump puts that far node between the seed and its neighbor, so both edges share one line.
  // Seat it past the neighbor. A node that already has a place, including one the user dragged, stays there.
  if (seatOuter && chain && hasPoint(chain.mid)) {
    const bridge = links.find((link) => {
      const ends = [link.source, link.target];
      return ends.includes(chain.mid.id) && ends.includes(chain.outer.id);
    });
    const gap = bridge ? proximityDistance(bridge, related) : 80;
    const at = pointPastNeighbor(chain.seed, chain.mid, gap);
    setStill(chain.outer, at.x, at.y);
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

function placeFan(seats: ProximitySeat[], seed: DrawNode, sole: boolean, related: boolean, links: GraphLink[]) {
  const arc = sole ? Math.PI * 2 : Math.PI * 1.2;
  const outward = sole ? -Math.PI / 2 : Math.atan2(seed.y ?? 0, seed.x ?? 0);
  // Similarity still radiates from the seed. Everything else is packed as a label's releases, or an alias.
  const similar = related ? seats.filter((seat) => seat.link.kind === "SIMILAR") : [];
  const rest = related ? seats.filter((seat) => seat.link.kind !== "SIMILAR") : seats;
  if (similar.length > 0) {
    const spots = similarSpots(similar, arc, outward);
    similar.forEach((seat, index) => {
      const spot = spots[index];
      if (!spot) return;
      setStill(seat.node, (seed.x ?? 0) + Math.cos(spot.angle) * spot.radius, (seed.y ?? 0) + Math.sin(spot.angle) * spot.radius);
    });
  }
  if (rest.length > 0) placeClumps(rest, seed, arc, outward, links);
}

// One sector per label: the label, then the releases it issued, with a gap before the next label.
// Aliases sit on a tight arc around the artist. A label seed's own releases stay around that seed.
function placeClumps(seats: ProximitySeat[], seed: DrawNode, arc: number, outward: number, links: GraphLink[]) {
  const byId = new Map(seats.map((seat) => [seat.node.id, seat.node]));
  const used = new Set<string>();
  const aliases = seats.filter((seat) => seat.node.entityType === "artist" && personOfSeed(seat.node.id, seed.id, links));
  for (const seat of aliases) used.add(seat.node.id);
  fanAround(seed, aliases.map((seat) => seat.node).sort(byName), 36, outward);

  const own: DrawNode[] = [];
  const buckets = new Map<string, { label: DrawNode | null; releases: DrawNode[] }>();
  const issuedEnds = (link: GraphLink) => {
    const labelId = link.source.startsWith("label:") ? link.source : link.target.startsWith("label:") ? link.target : "";
    const releaseId = link.source.startsWith("release:") ? link.source : link.target.startsWith("release:") ? link.target : "";
    return { labelId, releaseId };
  };
  for (const link of links) {
    if (link.kind !== "ISSUED") continue;
    const { labelId, releaseId } = issuedEnds(link);
    const release = byId.get(releaseId);
    if (labelId !== seed.id || !release || used.has(release.id)) continue;
    own.push(release);
    used.add(release.id);
  }
  for (const link of links) {
    if (link.kind !== "ISSUED") continue;
    const { labelId, releaseId } = issuedEnds(link);
    if (!labelId || !releaseId || labelId === seed.id) continue;
    if (!byId.has(releaseId) && !byId.has(labelId)) continue;
    const bucket = buckets.get(labelId) ?? { label: null, releases: [] };
    const label = byId.get(labelId);
    if (label) bucket.label = label;
    const release = byId.get(releaseId);
    if (release && !used.has(release.id)) {
      bucket.releases.push(release);
      used.add(release.id);
    }
    buckets.set(labelId, bucket);
  }
  for (const bucket of buckets.values()) if (bucket.label) used.add(bucket.label.id);
  fanAround(seed, own.sort(byName), proximityDistance({ kind: "ISSUED" }), outward);

  const clumps = [...buckets.values()]
    .filter((bucket) => bucket.label || bucket.releases.length > 0)
    .map((bucket) => ({ label: bucket.label, releases: bucket.releases.sort(byName) }))
    .sort((a, b) => (a.label?.name ?? a.releases[0]?.name ?? "").localeCompare(b.label?.name ?? b.releases[0]?.name ?? ""));
  const loose = seats.filter((seat) => !used.has(seat.node.id)).map((seat) => seat.node).sort(byName);
  if (clumps.length === 0) {
    const spots = packedSpots(loose.length, arc, outward);
    loose.forEach((node, index) => {
      const spot = spots[index];
      if (!spot) return;
      setStill(node, (seed.x ?? 0) + Math.cos(spot.angle) * spot.radius, (seed.y ?? 0) + Math.sin(spot.angle) * spot.radius);
    });
    return;
  }
  const centers = clumpCenters(clumps.length + (loose.length > 0 ? 1 : 0), arc, outward);
  clumps.forEach((clump, index) => {
    const center = centers[index];
    if (!center) return;
    placeOneClump(seed, clump.label, clump.releases, center.angle, center.radius);
  });
  const looseCenter = centers[clumps.length];
  if (!looseCenter) return;
  loose.forEach((node, index) => {
    const spread = Math.min(0.8, Math.max(0, loose.length - 1) * 0.35);
    const angle = loose.length === 1 ? looseCenter.angle : looseCenter.angle + (index / (loose.length - 1) - 0.5) * spread;
    setStill(node, (seed.x ?? 0) + Math.cos(angle) * looseCenter.radius, (seed.y ?? 0) + Math.sin(angle) * looseCenter.radius);
  });
}

function placeOneClump(seed: DrawNode, label: DrawNode | null, releases: DrawNode[], angle: number, radius: number) {
  const origin = {
    x: (seed.x ?? 0) + Math.cos(angle) * radius,
    y: (seed.y ?? 0) + Math.sin(angle) * radius,
  };
  if (label) setStill(label, origin.x, origin.y);
  fanAroundPoint(origin, releases, proximityDistance({ kind: "ISSUED" }), angle);
}

// Enough chord between two labels that their release fans do not start on top of each other.
const CLUMP_GAP = 130;

function clumpCenters(count: number, arc: number, outward: number): { angle: number; radius: number }[] {
  const spots: { angle: number; radius: number }[] = [];
  let radius = 110;
  let left = count;
  const full = arc > Math.PI * 1.9;
  while (left > 0) {
    const minSep = 2 * Math.asin(Math.min(0.9, CLUMP_GAP / 2 / radius));
    const slots = Math.max(1, Math.floor(arc / Math.max(minSep, 0.01)));
    const take = Math.min(left, slots);
    for (let index = 0; index < take; index++) {
      const angle = full ? outward + ((index + 0.5) / take) * arc : fanAngle(index, take, arc, outward);
      spots.push({ angle, radius });
    }
    left -= take;
    radius += FAN_GAP * 2;
  }
  return spots;
}

function fanAround(seed: DrawNode, nodes: DrawNode[], distance: number, outward: number) {
  fanAroundPoint({ x: seed.x ?? 0, y: seed.y ?? 0 }, nodes, distance, outward);
}

function fanAroundPoint(origin: { x: number; y: number }, nodes: DrawNode[], distance: number, outward: number) {
  if (nodes.length === 0) return;
  const ring = Math.max(distance, (nodes.length * 28) / (Math.PI * 1.6));
  const arc = nodes.length === 1 ? 0 : Math.min(Math.PI * 1.6, ((nodes.length - 1) * 28) / ring);
  nodes.forEach((node, index) => {
    const angle = nodes.length === 1 ? outward : outward + (index / (nodes.length - 1) - 0.5) * arc;
    setStill(node, origin.x + Math.cos(angle) * ring, origin.y + Math.sin(angle) * ring);
  });
}

function byName(a: DrawNode, b: DrawNode): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

function personOfSeed(id: string, seedId: string, links: GraphLink[]): boolean {
  return links.some((link) => {
    if (link.kind !== "ALIAS_OF" && link.kind !== "MEMBER_OF") return false;
    return (link.source === id && link.target === seedId) || (link.target === id && link.source === seedId);
  });
}

function issuedReleaseIds(labelId: string, links: GraphLink[]): string[] {
  const ids: string[] = [];
  for (const link of links) {
    if (link.kind !== "ISSUED") continue;
    if (link.source === labelId) ids.push(link.target);
    else if (link.target === labelId) ids.push(link.source);
  }
  return ids;
}

function placedIssuedReleases(labelId: string, links: GraphLink[], byId: Map<string, DrawNode>): DrawNode[] {
  const releases: DrawNode[] = [];
  for (const id of issuedReleaseIds(labelId, links)) {
    const node = byId.get(id);
    if (node && node.entityType === "release" && Number.isFinite(node.x) && Number.isFinite(node.y)) releases.push(node);
  }
  return releases;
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
  let structural: { node: DrawNode; link: GraphLink } | undefined;
  let fallback: { node: DrawNode; link: GraphLink } | undefined;
  for (const link of links) {
    const otherId = link.source === id ? link.target : link.target === id ? link.source : "";
    const other = otherId ? byId.get(otherId) : undefined;
    if (!other || !Number.isFinite(other.x) || !Number.isFinite(other.y)) continue;
    const pick = { node: other, link };
    if (link.kind === "ISSUED" || link.kind === "SUBLABEL_OF" || link.kind === "ALIAS_OF" || link.kind === "MEMBER_OF") {
      if (!structural || link.kind === "ISSUED") structural = pick;
    } else if (!fallback) fallback = pick;
  }
  return structural ?? fallback;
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

function linkPhrase(link: SimLink): string {
  // Artist and label lists sort related releases by year, and that year is stored on the
  // similarity edge. It is not a score, so the edge stays "similar".
  if (link.kind === "SIMILAR") {
    const base = link.score && !crossRelease(link) ? `similar ${link.score}` : "similar";
    return link.note ? `${base} · ${link.note}` : base;
  }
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
  // Similar links stay darker than the other edges, short of the label ink.
  const full = link.kind === "SIMILAR" ? 0.72 : 0.35;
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

function easeRef(value: { current: number }, target: number, clock: { current: number }): boolean {
  const now = performance.now();
  const dt = clock.current === 0 ? 16 : Math.min(48, Math.max(0, now - clock.current));
  clock.current = now;
  const step = 1 - Math.exp(-dt / FADE_TAU);
  const next = value.current + (target - value.current) * step;
  const snapped = Math.abs(next - target) < FADE_SNAP ? target : next;
  const moving = Math.abs(snapped - value.current) > 0.0005 || Math.abs(snapped - target) > FADE_SNAP;
  value.current = snapped;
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

function forceLabelSpread(links: SimLink[]): { (alpha: number): void; initialize: (nodes: DrawNode[]) => void } {
  let nodes: DrawNode[] = [];
  let clouds = new Map<string, number>();
  let family = new Set<string>();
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
        // A sublabel stays on its parent. The wide reach is for labels that do not belong together.
        const need = family.has(pairKey(a.id, b.id)) ? 72 : (clouds.get(a.id) ?? 28) + (clouds.get(b.id) ?? 28) + LABEL_CLOUD_GAP;
        if (dist >= need) continue;
        const push = ((need - dist) / need) * LABEL_PUSH * alpha;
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
    clouds = labelClouds(next, links);
    family = sublabelPairs(links);
  };
  return force;
}

function labelCloud(count: number): number {
  if (count <= 0) return 28;
  return 42 + 12 * Math.sqrt(count);
}

function labelClouds(nodes: DrawNode[], links: SimLink[]): Map<string, number> {
  const labels = new Set(nodes.filter((node) => node.entityType === "label").map((node) => node.id));
  const counts = new Map<string, number>();
  for (const id of labels) counts.set(id, 0);
  for (const link of links) {
    if (link.kind !== "ISSUED") continue;
    const source = endpointId(link.source);
    const target = endpointId(link.target);
    const label = labels.has(source) ? source : labels.has(target) ? target : "";
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const clouds = new Map<string, number>();
  for (const [id, count] of counts) clouds.set(id, labelCloud(count));
  return clouds;
}

function sublabelPairs(links: SimLink[]): Set<string> {
  const pairs = new Set<string>();
  for (const link of links) {
    if (link.kind !== "SUBLABEL_OF") continue;
    pairs.add(pairKey(endpointId(link.source), endpointId(link.target)));
  }
  return pairs;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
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
  links: SimLink[],
  hoverId: string | null,
  selectedId: string | null,
  scale: number,
  context: CanvasRenderingContext2D,
  images: boolean,
): Set<string> {
  const fontSize = LABEL_FONT / Math.max(scale, 0.01);
  context.font = `${fontSize}px sans-serif`;
  const pad = 3 / Math.max(scale, 0.01);
  const shown = new Set<string>();
  const boxes: Box[] = [];
  // Placed highest first. The hovered name takes a slot, then its neighbors, and those
  // names still hide one another. Everyone outside that set comes after, so a highlighted
  // name that only collided with an unlit node shows and that other name steps aside.
  const highlighted = hoverId ? neighborIds(links, hoverId) : null;
  const ranked = [...nodes].sort(
    (a, b) => labelRank(b, hoverId, selectedId, highlighted) - labelRank(a, hoverId, selectedId, highlighted),
  );
  for (const node of ranked) {
    if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
    const must = node.id === hoverId || (!hoverId && (node.id === selectedId || node.seed));
    const width = Math.max(context.measureText(node.name).width, node.name.length * fontSize * 0.5);
    const height = fontSize * 1.15;
    const radius = images ? outerHalf(node, true, 0, 0, scale) : node.seed ? 8 : 5;
    const box = { x: (node.x ?? 0) + radius + LABEL_GAP, y: (node.y ?? 0) - height / 2, w: width, h: height };
    if (must || !boxes.some((other) => overlaps(box, other, pad))) {
      shown.add(node.id);
      boxes.push(box);
    }
  }
  return shown;
}

function labelRank(
  node: DrawNode,
  hoverId: string | null,
  selectedId: string | null,
  highlighted: Set<string> | null,
): number {
  if (node.id === hoverId) return 4;
  if (highlighted?.has(node.id)) return 3;
  if (node.id === selectedId) return 2;
  if (node.seed) return 1;
  return 0;
}

function overlaps(a: Box, b: Box, pad: number): boolean {
  return a.x - pad < b.x + b.w && a.x + a.w + pad > b.x && a.y - pad < b.y + b.h && a.y + a.h + pad > b.y;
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

function playingHop(link: SimLink, play: { link: { hopIndex: number } | null; links: SimLink[] }): boolean {
  if (!play.link) return false;
  return play.links[play.link.hopIndex] === link;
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
  // Dividing by zoom keeps a constant screen size, which is right at the fitted view.
  // Past 1:1 the edge stretches while that size stays put, so the pulse thins out.
  // Grow it with zoom — slower than the graph — and sample tighter so it stays a band.
  const growth = Math.max(1, safe) ** 0.65;
  const length = Math.hypot(target.x - source.x, target.y - source.y);
  const steps = Math.min(72, Math.max(36, Math.ceil((length * safe) / 10)));
  for (let i = 0; i <= steps; i += 1) {
    const u = i / steps;
    const delta = u - peak;
    const spread = delta < 0 ? 0.32 : 0.14;
    const amount = Math.exp(-0.5 * (delta / spread) ** 2) * life;
    if (amount < 0.06) continue;
    const x = source.x + (target.x - source.x) * u;
    const y = source.y + (target.y - source.y) * u;
    const reach = ((12 + amount * 16) * growth) / safe;
    const ink = amount * (0.052 + 0.02 * Math.min(growth - 1, 1.5));
    fillAura(context, x, y, reach * 0.15, reach, mixHex(from, to, u), ink);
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
  context.shadowBlur = veil * (18 + breath * 42);
  context.fillStyle = rgba(color, veil * (0.36 + breath * 0.24));
  context.beginPath();
  context.arc(x, y, radius * 0.78, 0, Math.PI * 2);
  context.fill();
  context.restore();
  const ox = Math.sin((now - aura.breathOrigin) / 4200) * 0.7 * breath;
  const oy = Math.sin((now - aura.breathOrigin) / 3500) * 0.6 * breath;
  fillAura(context, x + ox, y + oy, radius * 0.5, radius + veil * (5 + breath * 10), color, alpha * veil * (0.24 + breath * 0.12));
  fillAura(context, x - ox, y - oy, radius * 0.85, radius + veil * (12 + drift * 17), color, alpha * veil * (0.09 + drift * 0.06));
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
  images: boolean,
  progress: number,
  lift: number,
  bitmap: HTMLImageElement | null,
  waiting: boolean,
  reveal: number,
  now: number,
) {
  const x = node.x ?? 0;
  const y = node.y ?? 0;
  const half = drawnHalf(node, images, progress, lift, scale);
  const color = nodeColor(palette, node.entityType);
  context.save();
  if (playing) paintNodeAura(context, x, y, images ? outerHalf(node, true, progress, lift, scale) : half, color, alpha, aura);
  context.globalAlpha = alpha;
  if (images) {
    traceShape(context, x, y, half, progress);
    context.save();
    context.clip();
    context.fillStyle = "#ffffff";
    context.fillRect(x - half, y - half, half * 2, half * 2);
    if (bitmap && reveal >= 1) drawFittedImage(context, bitmap, x, y, half * 2, progress);
    else if (bitmap) drawRevealingImage(context, bitmap, x, y, half, progress, reveal, color, alpha, now, scale, unitHash(node.id));
    else if (waiting) drawMosaic(context, x, y, half, color, alpha, now, scale, unitHash(node.id));
    else drawInitial(context, node.name, x, y, half);
    context.restore();
    const hairline = IMAGE_HAIRLINE / scale;
    const halo = IMAGE_HALO / scale;
    context.lineJoin = "round";
    traceShape(context, x, y, half + hairline + halo / 2, progress);
    context.lineWidth = halo;
    context.strokeStyle = color;
    context.stroke();
    traceShape(context, x, y, half + hairline / 2, progress);
    context.lineWidth = hairline;
    context.strokeStyle = "#ffffff";
    context.stroke();
  } else {
    context.beginPath();
    context.arc(x, y, half, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
  }
  if ((selected || hovered) && !images) {
    traceShape(context, x, y, half, progress);
    context.lineWidth = 2 / scale;
    // A selected node keeps the solid ring. Hover is the same ring, faded, so it reads apart from its neighbors.
    context.strokeStyle = selected ? palette.fg : rgba(palette.fg, HOVER_RING_ALPHA);
    context.stroke();
  }
  context.restore();
}

function drawLabel(
  node: DrawNode,
  context: CanvasRenderingContext2D,
  scale: number,
  alpha: number,
  subAlpha: number,
  fg: string,
  bg: string,
  radius: number,
) {
  const x = node.x;
  const y = node.y;
  if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const safe = Math.max(scale, 0.01);
  const left = x + radius + LABEL_GAP;
  context.save();
  context.globalAlpha = alpha;
  context.textAlign = "left";
  context.textBaseline = "middle";
  const fontSize = LABEL_FONT / safe;
  context.font = `${fontSize}px sans-serif`;
  paintHaloText(context, node.name, left, y, fg, bg, 3 / safe);
  const blurb = subAlpha > 0.02 ? labelSubtext(node) : null;
  if (blurb) {
    const maxWidth = LABEL_SUB_WIDTH / safe;
    const lines = wrapLabelLines(context, blurb, maxWidth, LABEL_SUB_LINES);
    // Sit a full line below the name so the softer subtext does not kiss the title.
    const gap = fontSize * 1.35;
    const leading = fontSize * 1.2;
    context.globalAlpha = alpha * subAlpha * 0.72;
    for (let i = 0; i < lines.length; i += 1) {
      paintHaloText(context, lines[i]!, left, y + gap + leading * i, fg, bg, 3 / safe);
    }
  }
  context.restore();
}

function labelSubtext(node: DrawNode): string | null {
  if (node.entityType === "release") {
    const styles = (node.styles ?? []).filter(Boolean);
    const year = node.year != null ? String(node.year) : "";
    const detail = styles.join(", ");
    if (year && detail) return `${year} · ${detail}`;
    return year || detail || null;
  }
  const profile = node.profile?.trim();
  return profile || null;
}

function paintHaloText(
  context: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  fg: string,
  bg: string,
  width: number,
) {
  // A soft plate of the page color, invisible on the empty canvas and a buffer over nodes.
  context.lineWidth = width;
  context.lineJoin = "round";
  context.miterLimit = 2;
  context.strokeStyle = rgba(bg, 0.88);
  context.strokeText(text, x, y);
  context.fillStyle = fg;
  context.fillText(text, x, y);
}

function wrapLabelLines(context: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = "";
  const push = (line: string) => {
    if (line) lines.push(line);
  };
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    const next = current ? `${current} ${word}` : word;
    if (context.measureText(next).width <= maxWidth) {
      current = next;
      continue;
    }
    if (lines.length === maxLines - 1) {
      push(fitEllipsis(context, current ? `${current} ${words.slice(i).join(" ")}` : word, maxWidth));
      return lines;
    }
    if (current) push(current);
    if (context.measureText(word).width > maxWidth) {
      if (lines.length === maxLines - 1) {
        push(fitEllipsis(context, word, maxWidth));
        return lines;
      }
      push(fitEllipsis(context, word, maxWidth));
      current = "";
      continue;
    }
    current = word;
  }
  if (current) {
    if (lines.length >= maxLines) {
      lines[maxLines - 1] = fitEllipsis(context, `${lines[maxLines - 1]} ${current}`, maxWidth);
    } else {
      push(current);
    }
  }
  return lines.slice(0, maxLines);
}

function fitEllipsis(context: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (context.measureText(text).width <= maxWidth) return text;
  const ellipsis = "…";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (context.measureText(text.slice(0, mid).trimEnd() + ellipsis).width <= maxWidth) low = mid;
    else high = mid - 1;
  }
  const clipped = text.slice(0, low).trimEnd();
  return clipped ? `${clipped}${ellipsis}` : ellipsis;
}

function parseImages(raw: string): boolean | null {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return null;
}

function restRadius(node: { seed: boolean }, images: boolean): number {
  if (!images) return node.seed ? 8 : 5;
  return node.seed ? IMAGE_SEED : IMAGE_DISC;
}

function drawnHalf(node: { seed: boolean }, images: boolean, progress: number, lift: number, scale: number): number {
  const rest = restRadius(node, images);
  if (!images) return rest;
  const grown = rest * SQUARE_GROW;
  const base = rest + (grown - rest) * progress;
  const floor = HOVER_MIN_PX / 2 / Math.max(scale, 0.01);
  return base + Math.max(0, floor - grown) * lift;
}

function outerHalf(node: { seed: boolean }, images: boolean, progress: number, lift: number, scale: number): number {
  const half = drawnHalf(node, images, progress, lift, scale);
  if (!images) return half;
  return half + (IMAGE_HAIRLINE + IMAGE_HALO) / Math.max(scale, 0.01);
}

function drawInitial(context: CanvasRenderingContext2D, name: string, x: number, y: number, half: number) {
  const letter = name.trim().slice(0, 1);
  if (!letter) return;
  context.fillStyle = "#000000";
  context.font = `${Math.max(half * 0.9, 1)}px sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(letter, x, y);
}

function shapeSample(from: number, to: number, start: number, now: number): number {
  const span = Math.min(1, Math.max(0, (now - start) / MORPH_MS));
  return from + (to - from) * span;
}

function shapeNow(shapes: Map<string, Shape>, id: string, now: number): number {
  const shape = shapes.get(id);
  return shape ? shapeSample(shape.from, shape.to, shape.start, now) : 0;
}

function liftNow(shapes: Map<string, Shape>, id: string, now: number): number {
  const shape = shapes.get(id);
  return shape ? shapeSample(shape.liftFrom, shape.liftTo, shape.liftStart, now) : 0;
}

function thumbUrlOf(node: DrawNode, known: Map<string, string | null>): string | null {
  if (known.has(node.id)) return known.get(node.id) ?? null;
  return node.thumbUrl ?? null;
}

function advanceShapes(
  nodes: DrawNode[],
  images: boolean,
  hoverId: string | null,
  selectedId: string | null,
  shapes: Map<string, Shape>,
  now: number,
): boolean {
  let moving = false;
  const seen = new Set<string>();
  for (const node of nodes) {
    seen.add(node.id);
    const shapeTarget = images && (node.id === hoverId || node.id === selectedId) ? 1 : 0;
    const liftTarget = images && node.id === hoverId ? 1 : 0;
    const current = shapes.get(node.id);
    const shapeValue = current ? shapeSample(current.from, current.to, current.start, now) : 0;
    const liftValue = current ? shapeSample(current.liftFrom, current.liftTo, current.liftStart, now) : 0;
    const shape: Shape = current ?? {
      from: shapeValue,
      to: shapeValue,
      start: now,
      liftFrom: liftValue,
      liftTo: liftValue,
      liftStart: now,
    };
    if (Math.abs(shape.to - shapeTarget) > 0.001) {
      shape.from = shapeValue;
      shape.to = shapeTarget;
      shape.start = now;
    }
    if (Math.abs(shape.liftTo - liftTarget) > 0.001) {
      shape.liftFrom = liftValue;
      shape.liftTo = liftTarget;
      shape.liftStart = now;
    }
    const shapeNext = shapeSample(shape.from, shape.to, shape.start, now);
    const liftNext = shapeSample(shape.liftFrom, shape.liftTo, shape.liftStart, now);
    if (Math.abs(shapeNext - shapeTarget) > 0.02 || Math.abs(liftNext - liftTarget) > 0.02) moving = true;
    else {
      shape.from = shapeTarget;
      shape.to = shapeTarget;
      shape.liftFrom = liftTarget;
      shape.liftTo = liftTarget;
    }
    shapes.set(node.id, shape);
  }
  for (const id of shapes.keys()) if (!seen.has(id)) shapes.delete(id);
  return moving;
}

function graphImageNodes(
  nodes: DrawNode[],
  known: Map<string, string | null>,
): { type: "artist" | "label" | "release"; id: number; anchor?: boolean }[] {
  const fetch: { type: "artist" | "label" | "release"; id: number; anchor?: boolean }[] = [];
  const anchors: { type: "artist" | "label" | "release"; id: number; anchor?: boolean }[] = [];
  let releases = false;
  for (const node of nodes) {
    const knownMiss = known.has(node.id) && !known.get(node.id);
    const url = thumbUrlOf(node, known);
    if (!url && !knownMiss) {
      fetch.push({ type: node.entityType, id: node.discogsId });
      if (node.entityType === "release") releases = true;
      continue;
    }
    if (node.entityType !== "release") anchors.push({ type: node.entityType, id: node.discogsId, anchor: true });
  }
  if (releases) fetch.push(...anchors);
  return fetch;
}

type HoverCover = {
  x: number;
  y: number;
  half: number;
  gap: number;
  button: number;
  expand: boolean;
};

function hoverCover(node: DrawNode, scale: number, expand: boolean): HoverCover | null {
  if (node.x == null || node.y == null || !Number.isFinite(node.x) || !Number.isFinite(node.y)) return null;
  const safe = Math.max(scale, 0.01);
  return {
    x: node.x,
    y: node.y,
    half: outerHalf(node, true, 1, 1, safe),
    gap: LABEL_GAP,
    button: PLAY_BUTTON / safe,
    expand,
  };
}

function coversPoint(cover: HoverCover, dx: number, dy: number): boolean {
  const { half, gap, button, expand } = cover;
  if (Math.abs(dx) <= half && Math.abs(dy) <= half) return true;
  const beside = dx <= -half && dx >= -half - gap - button && Math.abs(dy) <= button / 2;
  const below = expand && dy >= half && dy <= half + gap + button && Math.abs(dx) <= button / 2;
  return beside || below;
}

function traceCover(context: CanvasRenderingContext2D, cover: HoverCover) {
  const { x, y, half, gap, button, expand } = cover;
  context.rect(x - half, y - half, half * 2, half * 2);
  context.rect(x - half - gap - button, y - button / 2, gap + button, button);
  if (expand) context.rect(x - button / 2, y + half, button, gap + button);
}

function hitReach(node: DrawNode, zoom: number, images: boolean, shapes: Map<string, Shape>, hoverId: string | null, selectedId: string | null): number {
  const live = images ? shapeNow(shapes, node.id, performance.now()) : 0;
  const liveLift = images ? liftNow(shapes, node.id, performance.now()) : 0;
  const hovered = node.id === hoverId;
  const progress = images && (hovered || node.id === selectedId) ? 1 : live;
  const lift = images && hovered ? 1 : liveLift;
  const half = outerHalf(node, images, progress, lift, zoom);
  const cover = progress > 0.001 ? half * Math.SQRT2 : half;
  return Math.max(NODE_HIT, cover) * zoom;
}

function traceShape(context: CanvasRenderingContext2D, x: number, y: number, half: number, progress: number) {
  context.beginPath();
  if (progress <= 0.001) {
    context.arc(x, y, half, 0, Math.PI * 2);
    return;
  }
  context.roundRect(x - half, y - half, half * 2, half * 2, Math.max(0, half * (1 - progress)));
}

function pictureBusy(nodes: DrawNode[], known: Map<string, string | null>): boolean {
  const now = performance.now();
  for (const node of nodes) {
    const url = thumbUrlOf(node, known);
    if (!url) {
      if (isImagePending(node.entityType, node.discogsId)) return true;
      continue;
    }
    const hit = bitmapOf(url);
    if (hit == null) {
      if (!bitmapSlow(url, now)) return true;
      continue;
    }
    if (hit instanceof HTMLImageElement && revealActive(url, now)) return true;
  }
  return false;
}

function cellRank(col: number, row: number, salt: number): number {
  const n = Math.sin(col * 127.1 + row * 311.7 + salt * 74.7) * 43758.5453;
  return n - Math.floor(n);
}

function easeOutCubic(t: number): number {
  const u = 1 - Math.min(1, Math.max(0, t));
  return 1 - u * u * u;
}

const MOSAIC = ["#e4e4e4", "#111111"];

function drawMosaic(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  half: number,
  color: string,
  alpha: number,
  now: number,
  scale: number,
  seed: number,
) {
  const safe = Math.max(scale, 0.01);
  const cell = (4 + seed * 2.5) / safe;
  const cols = Math.max(1, Math.ceil((half * 2) / cell));
  const left = x - half;
  const top = y - half;
  const shiftX = Math.floor(seed * 19);
  const shiftY = Math.floor(((seed * 7.3) % 1) * 19);
  const bucket = Math.floor(now / 180) + Math.floor(seed * 8);
  const pad = 0.6 / safe;
  context.save();
  for (let row = 0; row < cols; row++) {
    for (let col = 0; col < cols; col++) {
      const n = cellRank(col + shiftX, row + shiftY, bucket);
      if (n > 0.72) continue;
      context.globalAlpha = alpha * (0.45 + (n % 0.4));
      context.fillStyle = n > 0.45 ? color : MOSAIC[n > 0.22 ? 0 : 1];
      context.fillRect(left + col * cell, top + row * cell, cell + pad, cell + pad);
    }
  }
  context.restore();
}

function drawRevealingImage(
  context: CanvasRenderingContext2D,
  image: HTMLImageElement,
  x: number,
  y: number,
  half: number,
  progress: number,
  reveal: number,
  color: string,
  alpha: number,
  now: number,
  scale: number,
  seed: number,
) {
  drawMosaic(context, x, y, half, color, alpha, now, scale, seed);
  const eased = easeOutCubic(reveal);
  if (eased <= 0) return;
  const safe = Math.max(scale, 0.01);
  const cell = (4 + seed * 2.5) / safe;
  const cols = Math.max(1, Math.ceil((half * 2) / cell));
  const left = x - half;
  const top = y - half;
  const pad = 0.6 / safe;
  const shiftX = Math.floor(seed * 19);
  const shiftY = Math.floor(((seed * 7.3) % 1) * 19);
  // 0–3 grow in from a corner. 4 grows out from the middle.
  const origin = Math.floor(seed * 5);
  context.save();
  context.beginPath();
  let any = false;
  for (let row = 0; row < cols; row++) {
    for (let col = 0; col < cols; col++) {
      const nx = cols <= 1 ? 0 : col / (cols - 1);
      const ny = cols <= 1 ? 0 : row / (cols - 1);
      const corner =
        origin === 4
          ? Math.hypot(nx - 0.5, ny - 0.5) / Math.SQRT1_2
          : Math.hypot(origin % 2 === 1 ? 1 - nx : nx, origin >= 2 && origin !== 4 ? 1 - ny : ny) / Math.SQRT2;
      const jitter = cellRank(col + shiftX, row + shiftY, 1 + Math.floor(seed * 23));
      if (corner * 0.75 + jitter * 0.25 > eased) continue;
      context.rect(left + col * cell, top + row * cell, cell + pad, cell + pad);
      any = true;
    }
  }
  if (any) {
    context.clip();
    drawFittedImage(context, image, x, y, half * 2, progress);
  }
  context.restore();
}

function drawFittedImage(context: CanvasRenderingContext2D, image: HTMLImageElement, x: number, y: number, size: number, progress: number) {
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  if (!width || !height) return;
  const cover = Math.max(size / width, size / height);
  const contain = Math.min(size / width, size / height);
  const fitted = cover + (contain - cover) * progress;
  context.drawImage(image, x - (width * fitted) / 2, y - (height * fitted) / 2, width * fitted, height * fitted);
}

const brokenUrls = new Set<string>();
