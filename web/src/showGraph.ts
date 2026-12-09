import { keepSeedComponent } from "../../shared/connected";
import type { EntityType, GraphLink, GraphLinkKind, GraphNode, GraphPayload, RelatedRow } from "../../shared/types";

export type GraphShow = Record<EntityType | "alias" | "member" | "sublabel" | "remix" | "compilation", boolean>;

export type ShownLink = GraphLink & { note?: string };

export const SHOW_PREF = "dis-graph-types";

export const DEFAULT_SHOW: GraphShow = {
  artist: true,
  label: true,
  release: true,
  alias: true,
  member: true,
  sublabel: true,
  remix: true,
  compilation: true,
};

export function showLimited(show: GraphShow): boolean {
  return (Object.keys(DEFAULT_SHOW) as (keyof GraphShow)[]).some((key) => !show[key]);
}

export const SHOW_FIELDS: { key: keyof GraphShow; label: string; parent?: keyof GraphShow }[] = [
  { key: "artist", label: "artists" },
  { key: "alias", label: "aliases", parent: "artist" },
  { key: "member", label: "group memberships", parent: "artist" },
  { key: "label", label: "labels" },
  { key: "sublabel", label: "sublabels", parent: "label" },
  { key: "release", label: "releases" },
  { key: "remix", label: "remixes", parent: "release" },
  { key: "compilation", label: "compilations", parent: "release" },
];

export function parseShow(raw: string): GraphShow | null {
  try {
    const value = JSON.parse(raw) as Partial<GraphShow>;
    if (!value || typeof value !== "object") return null;
    const show = { ...DEFAULT_SHOW };
    for (const key of Object.keys(DEFAULT_SHOW) as (keyof GraphShow)[]) {
      if (value[key] === false) show[key] = false;
      else if (value[key] === true) show[key] = true;
    }
    return show;
  } catch {
    return null;
  }
}

export function serializeShow(show: GraphShow): string {
  return JSON.stringify(show);
}

/** Nodes taken off this neighborhood. A seed stays. Links that touched a dropped node go with it. */
export function withoutNodes(payload: GraphPayload | null, removed: ReadonlySet<string>): GraphPayload | null {
  if (!payload || removed.size === 0) return payload;
  const drop = new Set<string>();
  for (const node of payload.nodes) {
    if (!node.seed && removed.has(node.id)) drop.add(node.id);
  }
  if (drop.size === 0) return payload;
  return {
    ...payload,
    nodes: payload.nodes.filter((node) => !drop.has(node.id)),
    links: payload.links.filter((link) => !drop.has(link.source) && !drop.has(link.target)),
  };
}

/**
 * Explore graph after the show toggles.
 * A remix or compilation release stays when a primary credit or a similarity edge remains.
 * Issuing the release does not keep it. An alias or membership edge folds into a similarity label.
 */
export function showGraph(payload: GraphPayload | null, show: GraphShow): { nodes: GraphNode[]; links: ShownLink[] } {
  if (!payload) return { nodes: [], links: [] };
  let nodes = payload.nodes.filter((node) => node.seed || show[node.entityType]);
  const hiddenIdentity = identityHidden(nodes, payload.links, show);
  const hiddenSublabel = sublabelHidden(nodes, payload.links, show);
  nodes = nodes.filter((node) => !hiddenIdentity.has(node.id) && !hiddenSublabel.has(node.id));
  const ids = new Set(nodes.map((node) => node.id));
  const hiddenReleases = new Set(
    nodes.filter((node) => node.entityType === "release" && releaseHidden(node, payload.links, ids, show)).map((node) => node.id),
  );
  nodes = nodes.filter((node) => !hiddenReleases.has(node.id));
  const kept = new Set(nodes.map((node) => node.id));
  const links = annotate(payload.links.filter((link) => kept.has(link.source) && kept.has(link.target)));
  return keepSeedComponent(nodes, links);
}

/** Base neighborhood plus nodes brought in by expanding. The base wins when an id is in both. */
export function mergeGraph(base: GraphPayload | null, extra: GraphPayload): GraphPayload | null {
  if (!base) return null;
  if (extra.nodes.length === 0 && extra.links.length === 0) return base;
  const nodes = new Map(base.nodes.map((node) => [node.id, node]));
  for (const node of extra.nodes) if (!nodes.has(node.id)) nodes.set(node.id, node);
  const links = [...base.links];
  const seen = new Set(base.links.map(linkKey));
  for (const link of extra.links) {
    const id = linkKey(link);
    if (seen.has(id) || !nodes.has(link.source) || !nodes.has(link.target)) continue;
    seen.add(id);
    links.push(link);
  }
  return { ...base, nodes: [...nodes.values()], links };
}

function linkKey(link: GraphLink): string {
  return `${link.kind}|${link.source}|${link.target}`;
}

export function keepRow(row: RelatedRow, graph: GraphPayload | null, shown: Set<string> | null, show: GraphShow): boolean {
  const id = `${row.type}:${row.id}`;
  const drawn = graph?.nodes.find((node) => node.id === id);
  if (drawn?.seed) return shown?.has(id) ?? true;
  if (!show[row.type]) return false;
  if (graph?.nodes.some((node) => node.id === id)) return shown?.has(id) ?? false;
  if (row.link === "alias" && !show.alias) return false;
  if (row.link === "member" && !show.member) return false;
  if (row.link === "both" && !show.alias && !show.member) return false;
  if (row.via === "remix" && !show.remix) return false;
  if (row.via === "compilation" && !show.compilation) return false;
  if (row.via === "remix-compilation" && !show.remix && !show.compilation) return false;
  return true;
}

function identityHidden(nodes: GraphNode[], links: GraphLink[], show: GraphShow): Set<string> {
  const seeds = new Set(nodes.filter((node) => node.seed).map((node) => node.id));
  const alias = new Set<string>();
  const member = new Set<string>();
  for (const link of links) {
    if (link.kind !== "ALIAS_OF" && link.kind !== "MEMBER_OF") continue;
    const bucket = link.kind === "ALIAS_OF" ? alias : member;
    if (seeds.has(link.source)) bucket.add(link.target);
    if (seeds.has(link.target)) bucket.add(link.source);
  }
  const hidden = new Set<string>();
  for (const node of nodes) {
    if (node.seed) continue;
    const isAlias = alias.has(node.id);
    const isMember = member.has(node.id);
    if (!isAlias && !isMember) continue;
    if ((isAlias && show.alias) || (isMember && show.member)) continue;
    hidden.add(node.id);
  }
  return hidden;
}

function sublabelHidden(nodes: GraphNode[], links: GraphLink[], show: GraphShow): Set<string> {
  const hidden = new Set<string>();
  if (show.sublabel) return hidden;
  const seeds = new Set(nodes.filter((node) => node.seed).map((node) => node.id));
  for (const link of links) {
    if (link.kind !== "SUBLABEL_OF") continue;
    if (seeds.has(link.source)) hidden.add(link.target);
    if (seeds.has(link.target)) hidden.add(link.source);
  }
  for (const node of nodes) if (node.seed) hidden.delete(node.id);
  return hidden;
}

function releaseHidden(node: GraphNode, links: GraphLink[], ids: Set<string>, show: GraphShow): boolean {
  if (node.seed) return false;
  let primary = false;
  let appears = false;
  let remix = false;
  let similar = false;
  for (const link of links) {
    const other = link.source === node.id ? link.target : link.target === node.id ? link.source : "";
    if (!other || !ids.has(other)) continue;
    if (link.kind === "PRIMARY_ON") primary = true;
    else if (link.kind === "APPEARS_ON") appears = true;
    else if (link.kind === "REMIXED") remix = true;
    else if (link.kind === "SIMILAR") similar = true;
  }
  if (primary || similar || (!appears && !remix)) return false;
  if (appears && show.compilation) return false;
  if (remix && show.remix) return false;
  return true;
}

function annotate(links: GraphLink[]): ShownLink[] {
  const identity = new Map<string, Set<GraphLinkKind>>();
  for (const link of links) {
    if (link.kind !== "ALIAS_OF" && link.kind !== "MEMBER_OF") continue;
    const key = pairKey(link.source, link.target);
    const kinds = identity.get(key) ?? new Set<GraphLinkKind>();
    kinds.add(link.kind);
    identity.set(key, kinds);
  }
  const similar = new Set(links.filter((link) => link.kind === "SIMILAR").map((link) => pairKey(link.source, link.target)));
  const shown: ShownLink[] = [];
  for (const link of links) {
    const key = pairKey(link.source, link.target);
    if ((link.kind === "ALIAS_OF" || link.kind === "MEMBER_OF") && similar.has(key)) continue;
    if (link.kind === "SIMILAR") {
      const note = identityNote(identity.get(key));
      shown.push(note ? { ...link, note } : link);
      continue;
    }
    shown.push(link);
  }
  return shown;
}

function identityNote(kinds: Set<GraphLinkKind> | undefined): string | undefined {
  if (!kinds || kinds.size === 0) return undefined;
  const parts: string[] = [];
  if (kinds.has("ALIAS_OF")) parts.push("alias of");
  if (kinds.has("MEMBER_OF")) parts.push("member of");
  return parts.join(" · ");
}

function pairKey(source: string, target: string): string {
  return source < target ? `${source}\0${target}` : `${target}\0${source}`;
}
