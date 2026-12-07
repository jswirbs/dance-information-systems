import { useEffect } from "react";
import type { EntityType, ExploreMode, RelatedRow, SearchHit } from "../../shared/types";
import { Ellipsis } from "./ellipsis";
import { HoverTip, useDelayedTip, useOverflowTitle } from "./tooltip";
import { ScrollList, Thumb } from "./ui";

export function ExplorePanel({
  seeds,
  mode,
  rows,
  error,
  loading,
  onRemoveSeed,
  relatedType,
  onMode,
  onRelated,
  onOpen,
  onHighlight,
}: {
  seeds: SearchHit[];
  mode: ExploreMode;
  rows: RelatedRow[];
  error: string | null;
  loading: boolean;
  onRemoveSeed: (seed: SearchHit) => void;
  relatedType: EntityType | null;
  onMode: (mode: ExploreMode) => void;
  onRelated: (type: EntityType) => void;
  onOpen: (type: EntityType, id: number) => void;
  onHighlight?: (id: string | null) => void;
}) {
  useEffect(() => () => onHighlight?.(null), [onHighlight]);
  const showRelated = seeds.length > 0 || rows.length > 0;
  return (
    <>
      {seeds.length > 0 && (
        <div className="chips">
          {seeds.map((seed) => (
            <button
              key={`${seed.type}:${seed.id}`}
              type="button"
              className={`chip ${seed.type}`}
              onClick={() => onRemoveSeed(seed)}
            >
              {seed.name || "…"}
              <span aria-hidden="true"> ×</span>
            </button>
          ))}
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
          {rows.length > 0 && (
            <ScrollList count={rows.length}>
              <ul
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
                {rows.map((row) => (
                  <li key={`${row.type}:${row.id}`} data-graph-id={`${row.type}:${row.id}`}>
                    <button type="button" onClick={() => onOpen(row.type, row.id)}>
                      <Thumb url={row.thumbUrl} name={row.name} type={row.type} />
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
                  </li>
                ))}
              </ul>
            </ScrollList>
          )}
        </>
      )}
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
