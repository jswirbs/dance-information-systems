import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EntityType, ExploreMode, GraphPayload, RelatedRow, SearchHit } from "../../shared/types";
import { Ellipsis } from "./ellipsis";
import { EntityPlayButton } from "./EntityPlay";
import { NodeContextMenu, placeNodeMenu, type NodeMenuState } from "./nodeMenu";
import { usePlayer } from "./player";
import { usePref } from "./prefs";
import { LimitNote } from "./LimitNote";
import { DEFAULT_SHOW, SHOW_PREF, keepRow, mergeGraph, parseShow, serializeShow, showGraph, showLimited, withoutNodes } from "./showGraph";
import { HoverTip, useDelayedTip, useOverflowTitle } from "./tooltip";
import { ScrollList, Thumb } from "./ui";

export function ExplorePanel({
  seeds,
  mode,
  rows,
  graph = null,
  error,
  loading,
  onRemoveSeed,
  relatedType,
  onMode,
  onRelated,
  onOpen,
  onHighlight,
  hoverId = null,
  selectedId = null,
  onToggleSeed,
  onReplaceSeed,
  onStartPath,
  onRemoveNode,
  removed = EMPTY_REMOVED,
  extra = EMPTY_EXTRA,
}: {
  seeds: SearchHit[];
  mode: ExploreMode;
  rows: RelatedRow[];
  graph?: GraphPayload | null;
  error: string | null;
  loading: boolean;
  onRemoveSeed: (seed: SearchHit) => void;
  relatedType: EntityType | null;
  onMode: (mode: ExploreMode) => void;
  onRelated: (type: EntityType) => void;
  onOpen: (type: EntityType, id: number) => void;
  onHighlight?: (id: string | null) => void;
  hoverId?: string | null;
  selectedId?: string | null;
  onToggleSeed?: (node: { entityType: EntityType; discogsId: number; name: string; seed: boolean }) => void;
  onReplaceSeed?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onStartPath?: (node: { entityType: EntityType; discogsId: number; name: string }) => void;
  onRemoveNode?: (node: { entityType: EntityType; discogsId: number; name: string; seed: boolean }) => void;
  removed?: ReadonlySet<string>;
  /** Nodes added by expanding. The list uses the same neighborhood as the graph. */
  extra?: GraphPayload;
}) {
  const [menu, setMenu] = useState<NodeMenuState | null>(null);
  const [playId, setPlayId] = useState<string | null>(null);
  const playingId = usePlayer().session?.anchor ?? null;
  const listRef = useRef<HTMLUListElement>(null);
  const scrolledFor = useRef<string | null>(null);
  const [show] = usePref(SHOW_PREF, DEFAULT_SHOW, parseShow, serializeShow);
  const listed = useMemo(() => {
    const neighborhood = mergeGraph(graph, extra);
    const visible = withoutNodes(neighborhood, removed);
    const shown = graph ? new Set(showGraph(visible, show).nodes.map((node) => node.id)) : null;
    return rows.filter((row) => keepRow(row, neighborhood, shown, show));
  }, [rows, graph, extra, show, removed]);
  const closeMenu = useCallback(() => setMenu(null), []);
  useEffect(() => () => onHighlight?.(null), [onHighlight]);
  useEffect(() => {
    if (!selectedId) {
      scrolledFor.current = null;
      return;
    }
    if (scrolledFor.current === selectedId) return;
    const list = listRef.current;
    const container = list?.closest<HTMLElement>(".rows-scroll-body");
    if (!list || !container) return;
    const row = list.querySelector<HTMLElement>(`[data-graph-id="${CSS.escape(selectedId)}"]`);
    if (!row) return;
    scrolledFor.current = selectedId;
    if (container.matches(":hover")) return;
    const delta =
      row.getBoundingClientRect().top - container.getBoundingClientRect().top - (container.clientHeight - row.offsetHeight) / 2;
    if (Math.abs(delta) < 2) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    container.scrollTo({ top: container.scrollTop + delta, behavior: reduced ? "auto" : "smooth" });
  }, [selectedId, listed]);
  const showRelated = seeds.length > 0 || rows.length > 0;

  function openRowMenu(row: RelatedRow, x: number, y: number) {
    const seed = seeds.some((item) => item.type === row.type && item.id === row.id);
    setMenu(
      placeNodeMenu(
        { name: row.name, seed, entityType: row.type, discogsId: row.id },
        x,
        y,
        {
          seed: onToggleSeed != null,
          replace: onReplaceSeed != null && !seed,
          stops: false,
          explore: false,
          path: onStartPath != null,
          remove: onRemoveNode != null && !seed,
        },
      ),
    );
  }
  return (
    <>
      {seeds.length > 0 && (
        <div className="chips">
          {seeds.map((seed) => {
            const selected = selectedId === `${seed.type}:${seed.id}`;
            return (
              <div key={`${seed.type}:${seed.id}`} className={`chip ${seed.type}${selected ? " on" : ""}`}>
                <button
                  type="button"
                  className="chip-name"
                  aria-current={selected ? "true" : undefined}
                  onClick={() => onOpen(seed.type, seed.id)}
                >
                  {seed.name || "…"}
                </button>
                <button
                  type="button"
                  className="chip-x"
                  aria-label={`Remove ${seed.name || "seed"}`}
                  title="Remove seed"
                  onClick={() => onRemoveSeed(seed)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}
      {showRelated && (
        <>
          <hr className="path-rule" />
          <div className="toggle" role="tablist" aria-label="Explore">
            <button type="button" role="tab" aria-selected={mode === "connections"} onClick={() => onMode("connections")}>
              Connections
            </button>
            {relatedTargets(seeds).map((type) => (
              <button
                key={type}
                type="button"
                role="tab"
                aria-selected={mode === "related" && relatedType === type}
                onClick={() => onRelated(type)}
              >
                Related {type}s
              </button>
            ))}
            {relatedTargets(seeds).length === 0 && (
              <button type="button" role="tab" aria-selected={mode === "related"} onClick={() => onMode("related")}>
                Related
              </button>
            )}
          </div>
          {error && <p className="error">{error}</p>}
          {loading && !error && (
            <p className="loading-note">
              Loading the neighborhood
              <Ellipsis />
            </p>
          )}
          {!loading && !error && listed.length === 0 && (
            <div className="path-empty loading-note">
              <p>No nodes to show.</p>
              {showLimited(show) && <LimitNote />}
            </div>
          )}
          {listed.length > 0 && (
            <ScrollList count={listed.length}>
              <ul
                ref={listRef}
                className="rows related-rows"
                onPointerOver={(event) => {
                  const id = graphIdFrom(event.target);
                  if (id) onHighlight?.(id);
                }}
                onPointerOut={(event) => {
                  const next = event.relatedTarget;
                  if (next instanceof Node && event.currentTarget.contains(next) && graphIdFrom(next)) return;
                  onHighlight?.(null);
                }}
              >
                {listed.map((row) => {
                  const id = `${row.type}:${row.id}`;
                  const showPlay = playId === id || playingId === id;
                  const className = [row.type, selectedId === id ? "on" : "", hoverId === id ? "hover" : "", showPlay ? "has-play" : ""]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <li
                      key={id}
                      className={className}
                      data-graph-id={id}
                      onPointerEnter={() => setPlayId(id)}
                      onPointerLeave={(event) => {
                        if (staysInRow(event.currentTarget, event.relatedTarget)) return;
                        setPlayId((hot) => (hot === id ? null : hot));
                      }}
                      onFocus={() => setPlayId(id)}
                      onBlur={(event) => {
                        if (staysInRow(event.currentTarget, event.relatedTarget)) return;
                        setPlayId((hot) => (hot === id ? null : hot));
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        openRowMenu(row, event.clientX, event.clientY);
                      }}
                    >
                      <button type="button" onClick={() => onOpen(row.type, row.id)}>
                        <Thumb url={row.thumbUrl} name={row.name} type={row.type} id={row.id} />
                        <span className="row-copy">
                          <strong>
                            <RowName name={row.name} />
                            {mode === "related" && row.scoreNote && <ScoreMark value={row.score} note={row.scoreNote} />}
                          </strong>
                          <small>{row.reason}</small>
                          {row.type === "release" && (
                            <small className="meta">{[row.year, row.styles.slice(0, 3).join(", ")].filter(Boolean).join(" · ")}</small>
                          )}
                        </span>
                      </button>
                      {showPlay && <EntityPlayButton className="row-play" type={row.type} id={row.id} name={row.name} titled />}
                    </li>
                  );
                })}
              </ul>
            </ScrollList>
          )}
        </>
      )}
      <NodeContextMenu
        menu={menu}
        onClose={closeMenu}
        seedCount={seeds.length}
        onToggleSeed={onToggleSeed}
        onReplaceSeed={onReplaceSeed}
        onStartPath={onStartPath}
        onRemoveNode={onRemoveNode}
      />
    </>
  );
}

function RowName({ name }: { name: string }) {
  const tip = useOverflowTitle<HTMLSpanElement>(name);
  return (
    <span className="row-name" ref={tip.ref} title={tip.title}>
      {name}
    </span>
  );
}

function staysInRow(current: EventTarget, next: EventTarget | null): boolean {
  return next instanceof Node && current instanceof Node && current.contains(next);
}

function graphIdFrom(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>("[data-graph-id]")?.dataset.graphId ?? null;
}

function relatedTargets(seeds: SearchHit[]): EntityType[] {
  const types: EntityType[] = [];
  for (const seed of seeds) {
    if (!types.includes(seed.type)) types.push(seed.type);
  }
  return types;
}

function ScoreMark({ value, note }: { value: number; note: string }) {
  const tip = useDelayedTip<HTMLElement>(Boolean(note));
  return (
    <em className="score" ref={tip.ref} onMouseEnter={tip.enter} onMouseLeave={tip.leave}>
      {formatScore(value)}
      {tip.tip && (
        <HoverTip tip={tip.tip}>
          <ScoreNote note={note} />
        </HoverTip>
      )}
    </em>
  );
}

function ScoreNote({ note }: { note: string }) {
  const split = note.indexOf("\n\n");
  if (split === -1) return note;
  return (
    <>
      {note.slice(0, split)}
      <span className="score-tip-math">{note.slice(split + 2)}</span>
    </>
  );
}

function formatScore(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

const EMPTY_REMOVED: ReadonlySet<string> = new Set();
const EMPTY_EXTRA: GraphPayload = { nodes: [], links: [] };
