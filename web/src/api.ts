import type {
  EntityDetail,
  EntityType,
  ExploreMode,
  GraphPayload,
  EntitySummary,
  ImageBatch,
  ImageRequestNode,
  ImageResult,
  PathKind,
  PathPayload,
  PlaybackPayload,
  RelatedRow,
  SearchHit,
  Seed,
} from "../../shared/types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`);
  }
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw await apiError(response);
  return response.json() as Promise<T>;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await apiError(response);
  return response.json() as Promise<T>;
}

async function apiError(response: Response): Promise<ApiError> {
  const body = await response.json().catch(() => null);
  const code = typeof body?.error === "string" ? body.error : response.statusText;
  return new ApiError(response.status, code);
}

export const api = {
  search: (q: string) => getJson<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}`),
  related: (seeds: Seed[], mode: ExploreMode, limit = 25, target?: EntityType) =>
    postJson<RelatedRow[]>("/api/related", { seeds, mode, limit, ...(target ? { target } : {}) }),
  graph: (seeds: Seed[], mode: ExploreMode, nodeCap: number, target?: EntityType) =>
    postJson<GraphPayload>("/api/graph", { seeds, mode, nodeCap, ...(target ? { target } : {}) }),
  expand: (type: EntityType, id: number, present: Seed[], limit = 8) =>
    postJson<GraphPayload>("/api/expand", { type, id, present, limit }),
  path: (stops: Seed[], kind: PathKind, seed: number, avoid?: string, show?: Record<string, boolean>) =>
    postJson<PathPayload>("/api/path", { stops, kind, seed, ...(avoid ? { avoid } : {}), ...(show ? { show } : {}) }),
  youtubeSearch: (q: string) => getJson<{ videoId: string | null; searchUrl: string }>(`/api/youtube-search?q=${encodeURIComponent(q)}`),
  entity: (type: EntityType, id: number) => getJson<EntityDetail>(`/api/entities/${type}/${id}`),
  summary: (refs: Seed[]) =>
    getJson<EntitySummary[]>(
      `/api/entities/summary?refs=${encodeURIComponent(refs.map((ref) => `${ref.type}:${ref.id}`).join(","))}`,
    ),
  playback: (type: EntityType, id: number) => getJson<PlaybackPayload>(`/api/entities/${type}/${id}/playback`),
  image: (type: EntityType, id: number) => postJson<ImageResult>(`/api/entities/${type}/${id}/image`, {}),
  images: (nodes: ImageRequestNode[], priority = false) => postJson<ImageBatch>("/api/images", { nodes, ...(priority ? { priority: true } : {}) }),
};
