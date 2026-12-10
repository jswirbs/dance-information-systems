export type EntityType = "artist" | "label" | "release";
/** Connections is the one-hop catalog. Related is same-type peers, one neighborhood per seed. */
export type ExploreMode = "connections" | "related";
export type Seed = {
    type: EntityType;
    id: number;
};
export type SearchHit = {
    type: EntityType;
    id: number;
    name: string;
    thumbUrl: string | null;
    disambiguator: string | null;
};
export type EntitySummary = SearchHit & {
    missing: boolean;
};
export type ReasonPiece = {
    seedName: string;
    text: string;
};
export type RelatedRow = {
    type: EntityType;
    id: number;
    name: string;
    /** Similarity weight. A direct catalog membership (a label's releases, an artist's discography) scores 1 per seed. */
    score: number;
    reason: string;
    reasons: ReasonPiece[];
    scoreNote: string;
    /** Alias of a seed, a membership with a seed, or both. Not part of the score. */
    link?: "alias" | "member" | "both";
    /** A release listed only through a remix credit, a compilation appearance, or both. */
    via?: "remix" | "compilation" | "remix-compilation";
    thumbUrl: string | null;
    year: number | null;
    country: string | null;
    genres: string[];
    styles: string[];
};
export type GraphNode = {
    id: string;
    entityType: EntityType;
    discogsId: number;
    name: string;
    seed: boolean;
    year?: number | null;
    thumbUrl?: string | null;
    /** Release styles, for the hover label subtext. */
    styles?: string[];
    /** Artist or label profile, plain text for the hover label subtext. */
    profile?: string | null;
};
export type GraphLinkKind = "SIMILAR" | "ISSUED" | "PRIMARY_ON" | "APPEARS_ON" | "REMIXED" | "ALIAS_OF" | "SUBLABEL_OF" | "MEMBER_OF";
export type GraphLink = {
    source: string;
    target: string;
    kind: GraphLinkKind;
    score?: number;
};
export type GraphPayload = {
    nodes: GraphNode[];
    links: GraphLink[];
    /** Connections seeds whose catalog neighbors are already drawn, so expand starts disabled. */
    closedSeeds?: string[];
};
export type PathKind = "shortest" | "random";
export type PathTrack = {
    releaseId: number;
    releaseName: string;
    artistId: number | null;
    artistName: string | null;
    title: string;
    position: string;
    duration: string;
    hopIndex: number;
    videoSrc: string | null;
    searchQuery: string;
};
export type PathPayload = {
    hops: number | null;
    shortestHops: number | null;
    limit: number;
    nodes: GraphNode[];
    links: GraphLink[];
    rows: RelatedRow[];
    tracks: PathTrack[];
    /** Seed of the attempt that produced this walk. A later request with this seed and no `avoid` repeats it. */
    appliedSeed: number;
    fallback?: "shortest";
    unchanged?: boolean;
};
export type Credit = {
    id: number;
    name: string;
    anv: string;
    role: string;
    scope: "release" | "track";
    track?: string;
};
export type AliasRef = {
    id: number;
    name: string;
};
export type IssuedLabel = {
    id: number;
    name: string;
    catno: string | null;
};
export type CreditedArtist = {
    id: number;
    name: string;
    roles: string[];
};
export type Track = {
    position: string;
    title: string;
    duration: string;
    artists: {
        id: number;
        name: string;
        anv: string;
    }[];
};
export type CompanyCredit = {
    id: number;
    name: string;
    entityType: string;
    catno: string;
};
export type VideoLink = {
    src: string;
    title: string;
};
export type Identifier = {
    type: string;
    value: string;
    description: string;
};
export type AboutMark = "bold" | "italic" | "underline" | "strike";
export type AboutEntity = EntityType | "master";
export type AboutMention = {
    entity: AboutEntity;
    /** Discogs id when the tag or URL names one. Null for an artist or label linked only by name that we could not find. */
    id: number | null;
    name: string;
    inCatalog: boolean;
};
export type AboutRun = {
    kind: "text";
    text: string;
} | {
    kind: "mark";
    mark: AboutMark;
    children: AboutRun[];
} | ({
    kind: "mention";
} & AboutMention) | {
    kind: "url";
    href: string;
    text: string;
};
export type ReleaseEdition = {
    id: number;
    country: string | null;
    formatSummary: string[];
    label: string | null;
    main: boolean;
};
export type EntityDetail = {
    type: EntityType;
    id: number;
    name: string;
    imageUrl: string | null;
    thumbUrl: string | null;
    imageCount: number;
    realname: string | null;
    profile: string | null;
    contactInfo: string | null;
    dataQuality: string | null;
    nameVariations: string[];
    urls: string[];
    country: string | null;
    released: string | null;
    year: number | null;
    notes: string | null;
    genres: string[];
    styles: string[];
    formatNames: string[];
    formatSummary: string[];
    credits: Credit[];
    tracklist: Track[];
    companies: CompanyCredit[];
    videos: VideoLink[];
    identifiers: Identifier[];
    masterId: number | null;
    isMainRelease: boolean | null;
    aliases: AliasRef[];
    parent: AliasRef | null;
    labels: IssuedLabel[];
    creditedArtists: CreditedArtist[];
    /** Profile, or release notes when there is no profile, with Discogs tags turned into mentions. */
    about: AboutRun[] | null;
    /** Pressing shown in the panel. For a release this is the Discogs release id, which matches `id` for the main pressing. */
    editionId: number | null;
    editions: ReleaseEdition[];
};
export type ImageResult = {
    imageUrl: string | null;
    thumbUrl: string | null;
    fetched: boolean;
};
export type ImageRequestNode = {
    type: EntityType;
    id: number;
    /** The stored URL failed to load. Clear it and fetch again. */
    failed?: boolean;
    /** On screen so releases can be grouped under it. Do not fetch this entity's own image. */
    anchor?: boolean;
};
export type ImageNodeStatus = "ready" | "miss" | "pending" | "limited" | "unavailable";
export type ImageNodeResult = {
    type: EntityType;
    id: number;
    imageUrl: string | null;
    thumbUrl: string | null;
    status: ImageNodeStatus;
};
export type ImageBatch = {
    images: ImageNodeResult[];
};
/** A release reduced to what playback needs. */
export type PlaybackRelease = {
    id: number;
    name: string;
    tracklist: Track[];
    credits: Credit[];
    videos: VideoLink[];
};
/** `lead` is false when an artist only appears on or remixed the release, so playback queues their tracks. */
export type PlaybackPayload = {
    release: PlaybackRelease;
    lead?: boolean;
} | {
    error: "no_release";
};
