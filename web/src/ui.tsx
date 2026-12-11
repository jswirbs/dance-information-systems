import { ImageGeneration, PRESETS, type ImageGenerationHandle } from "img-fx";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { discogsMentionUrl } from "../../shared/discogsText";
import { profileLinks, type ProfileLink } from "../../shared/siteLinks";
import type { AboutMention, AboutRun, AliasRef, Credit, EntityDetail, EntityType, IssuedLabel, ReleaseEdition } from "../../shared/types";
import { EntityPlayButton } from "./EntityPlay";
import { ReleaseTracks } from "./ReleaseTracks";
import { SiteIcon } from "./siteIcons";
import { IMAGE_REVEAL_MS, bitmapOf, bitmapSlow, requestBitmap, subscribeBitmaps } from "./bitmaps";
import { isImagePending, reportBrokenImage, subscribeImagePending } from "./images";
import { holdRevealFit, installRevealFit } from "./revealFit";
import { useTheme } from "./theme";

installRevealFit();

// The preset's reveal is 3s. A quarter faster, and absolute so a reload doesn't keep shrinking it.
for (const mode of Object.values(PRESETS["pixels-organic"].modes)) {
  mode.revealConfig.duration = 2.25;
  mode.revealConfig.pixDuration = 2;
}

export function ScrollList({ count, children }: { count: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const { above, below } = useScrollEdges(ref, count);
  return (
    <div className="rows-scroll">
      <div className="rows-scroll-body" ref={ref}>
        {children}
      </div>
      <div className={`rows-fade top${above ? " on" : ""}`} aria-hidden="true" />
      <div className={`rows-fade bottom${below ? " on" : ""}`} aria-hidden="true" />
    </div>
  );
}

function useScrollEdges(ref: RefObject<HTMLElement | null>, itemCount: number) {
  const [edges, setEdges] = useState({ above: false, below: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const above = el.scrollTop > 2;
      const below = el.scrollHeight - el.scrollTop - el.clientHeight > 2;
      setEdges((current) => (current.above === above && current.below === below ? current : { above, below }));
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [ref, itemCount]);
  return edges;
}

function AliasList({ aliases, onPick }: { aliases: AliasRef[]; onPick: (id: number) => void }) {
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState<number | null>(null);
  const measureRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (expanded) return;
    const root = measureRef.current;
    if (!root) return;
    const apply = () => {
      const next = aliasLimit(root);
      setLimit((current) => (current === next ? current : next));
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(root);
    return () => observer.disconnect();
  }, [aliases, expanded]);

  const shown = expanded || limit == null ? aliases : aliases.slice(0, limit);
  const hidden = aliases.length - shown.length;

  return (
    <div className="aka-wrap">
      {!expanded && (
        <div className="aka aka-measure" ref={measureRef} aria-hidden="true">
          {aliases.map((alias, index) => (
            <Fragment key={alias.id}>
              {index > 0 ? " " : null}
              <span className="name-with-comma" data-alias="">
                <span className="text-button">{alias.name}</span>
                {index < aliases.length - 1 ? "," : null}
              </span>
            </Fragment>
          ))}
          <span className="more-probe" data-more-probe="" />
        </div>
      )}
      <div className="aka">
        {shown.map((alias, index) => (
          <Fragment key={alias.id}>
            {index > 0 ? " " : null}
            <span className="name-with-comma">
              <button type="button" className="text-button" onClick={() => onPick(alias.id)}>
                {alias.name}
              </button>
              {index < shown.length - 1 || hidden > 0 ? "," : null}
            </span>
          </Fragment>
        ))}
        {hidden > 0 && (
          <>
            {" "}
            <button type="button" className="text-button" onClick={() => setExpanded(true)}>
              {`& ${hidden} more`}
            </button>
          </>
        )}
        {expanded && limit != null && limit < aliases.length && (
          <button type="button" className="text-button alias-collapse" onClick={() => setExpanded(false)}>
            collapse
          </button>
        )}
      </div>
    </div>
  );
}

function aliasLimit(root: HTMLElement): number {
  const tokens = [...root.querySelectorAll<HTMLElement>("[data-alias]")];
  const total = tokens.length;
  if (total === 0) return 0;
  const tops = lineTops(tokens);
  if (tops.length <= 2) return total;

  const line2 = tops[1];
  const probe = root.querySelector<HTMLElement>("[data-more-probe]");
  if (!probe) return total;
  const right = root.getBoundingClientRect().right;
  let count = tokens.filter((token) => token.getBoundingClientRect().top <= line2 + 2).length;

  const fits = (n: number) => {
    const hidden = total - n;
    if (hidden <= 0) return true;
    const last = tokens[n - 1];
    if (!last) return false;
    const top = last.getBoundingClientRect().top;
    if (top > line2 + 2) return false;
    if (top < line2 - 2) return true;
    probe.textContent = ` & ${hidden} more`;
    return last.getBoundingClientRect().right + probe.offsetWidth <= right + 1;
  };

  while (count > 0 && !fits(count)) count -= 1;
  return Math.max(count, 1);
}

function lineTops(tokens: HTMLElement[]): number[] {
  const tops: number[] = [];
  for (const token of tokens) {
    const top = token.getBoundingClientRect().top;
    if (!tops.some((line) => Math.abs(line - top) < 2)) tops.push(top);
  }
  tops.sort((a, b) => a - b);
  return tops;
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function discogsHref(type: EntityType, id: number): string {
  return `https://www.discogs.com/${type}/${id}`;
}

function plural(word: string, count: number): string {
  if (count === 1) return word;
  return word.endsWith("s") ? `${word}es` : `${word}s`;
}

function editionLine(edition: ReleaseEdition): string {
  const parts = [...edition.formatSummary, edition.country, edition.label].map((part) => part?.trim() ?? "").filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join(", ") : "pressing";
}

function mainArtists(record: EntityDetail): Credit[] {
  return record.credits.filter((credit) => credit.scope === "release" && credit.role === "Main" && (credit.anv || credit.name));
}

function formatReleased(released: string | null, year: number | null): string | null {
  const value = released?.trim();
  if (value) {
    const match = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/.exec(value);
    if (!match) return value;
    const yearText = match[1] ?? "";
    const month = match[2] && match[2] !== "00" ? Number(match[2]) : 0;
    const day = match[3] && match[3] !== "00" ? Number(match[3]) : 0;
    const monthName = month >= 1 && month <= 12 ? MONTHS[month - 1] : null;
    if (monthName && day >= 1 && day <= 31) return `${monthName} ${day}, ${yearText}`;
    if (monthName) return `${monthName} ${yearText}`;
    return yearText;
  }
  return year ? String(year) : null;
}

function FactNames({
  items,
  onPick,
}: {
  items: { key: string; id: number; label: string; note?: string | null }[];
  onPick: (id: number) => void;
}) {
  return items.map((item, index) => (
    <Fragment key={item.key}>
      {index > 0 ? " " : null}
      <span className="name-with-comma">
        {item.id > 0 ? (
          <button type="button" className="text-button" onClick={() => onPick(item.id)}>
            {item.label}
          </button>
        ) : (
          item.label
        )}
        {item.note ? ` · ${item.note}` : ""}
        {index < items.length - 1 ? "," : null}
      </span>
    </Fragment>
  ));
}

function labelItems(labels: IssuedLabel[]) {
  return labels.map((label, index) => ({
    key: `${label.id}-${label.catno ?? ""}-${index}`,
    id: label.id,
    label: label.name,
    note: label.catno,
  }));
}

export function Thumb({ url, name, type, id }: { url: string | null; name: string; type: EntityType; id?: number }) {
  return <EntityImage url={url} name={name} type={type} id={id} className="thumb" />;
}

function useImagePending(type: EntityType | null, id: number | null): boolean {
  return useSyncExternalStore(
    subscribeImagePending,
    () => type != null && id != null && isImagePending(type, id),
    () => false,
  );
}

function useBitmap(url: string | null): HTMLImageElement | "error" | null {
  const hit = useSyncExternalStore(subscribeBitmaps, () => (url ? bitmapOf(url) : null), () => null);
  useEffect(() => {
    if (url) requestBitmap(url);
  }, [url]);
  return hit;
}

function useOnScreen(ref: RefObject<HTMLElement | null>): boolean {
  const [onScreen, setOnScreen] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const margin = 80;
    const rect = el.getBoundingClientRect();
    setOnScreen(rect.bottom > -margin && rect.top < window.innerHeight + margin && rect.width > 0);
    const observer = new IntersectionObserver(
      ([entry]) => setOnScreen(entry.isIntersecting),
      { rootMargin: `${margin}px` },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return onScreen;
}

function EntityImage({
  url,
  name,
  type,
  id,
  className,
  large,
}: {
  url: string | null;
  name: string;
  type: EntityType;
  id?: number;
  className: string;
  large?: boolean;
}) {
  const pending = useImagePending(type, id ?? null);
  const bitmap = useBitmap(url);
  const boxRef = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(boxRef);
  const arrival = useRef<{ url: string | null; animate: boolean }>({ url: null, animate: false });
  const [shownFor, setShownFor] = useState<string | null>(null);
  const current = url ?? null;
  if (arrival.current.url !== current) {
    // Already decoded when this url shows up: swap the picture, no reveal.
    arrival.current = { url: current, animate: current == null || !(bitmapOf(current) instanceof HTMLImageElement) };
  }
  const decoded = bitmap instanceof HTMLImageElement;
  const slow = url != null && bitmapSlow(url);
  useEffect(() => {
    if (url && bitmap === "error" && id != null) reportBrokenImage(type, id, url);
  }, [bitmap, id, type, url]);
  useEffect(() => {
    if (!url || !decoded || !arrival.current.animate || shownFor === url) return;
    const timer = window.setTimeout(() => setShownFor(url), IMAGE_REVEAL_MS + 400);
    return () => window.clearTimeout(timer);
  }, [decoded, shownFor, url]);

  const letter = <span className={`placeholder${large ? " large" : ""} ${type}`}>{name.slice(0, 1)}</span>;
  let body: ReactNode;
  if (bitmap === "error" || (!url && !pending) || (slow && !decoded)) {
    body = letter;
  } else if (url && decoded && (!arrival.current.animate || slow || !onScreen || shownFor === url)) {
    body = <img src={url} alt="" />;
  } else if (onScreen && (pending || Boolean(url))) {
    body = (
      <GeneratingImage
        key={url ?? "pending"}
        url={url}
        ready={decoded}
        boxRef={boxRef}
        onShown={() => url && setShownFor(url)}
      />
    );
  } else {
    body = letter;
  }
  return (
    <div ref={boxRef} className={className}>
      {body}
    </div>
  );
}

function GeneratingImage({
  url,
  ready,
  boxRef,
  onShown,
}: {
  url: string | null;
  ready: boolean;
  boxRef: RefObject<HTMLElement | null>;
  onShown: () => void;
}) {
  const { theme, palette } = useTheme();
  const ref = useRef<ImageGenerationHandle>(null);
  const onShownRef = useRef(onShown);
  onShownRef.current = onShown;
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!url || !box) return;
    // img-fx cover-crops unless this box's --image-fit is applied to that blit.
    return holdRevealFit(url, box);
  }, [boxRef, url]);
  useEffect(() => {
    if (!url || !ready) return;
    ref.current?.triggerReveal({ hold: "manual" });
  }, [ready, url]);
  return (
    <ImageGeneration
      ref={ref}
      className="entity-reveal"
      preset="pixels-organic"
      theme={theme}
      cardBg={palette.bg}
      images={url ? url : []}
      borderRadius={0}
      onCycle={(event) => {
        if (event.phase === "visible") onShownRef.current();
      }}
    >
      <span className="image-load-box" />
    </ImageGeneration>
  );
}

export type DetailAction = { label: string; onClick: () => void };

export function Detail({
  record,
  actions,
  onOpen,
  onMention,
}: {
  record: EntityDetail;
  actions?: DetailAction[];
  onOpen: (type: EntityType, id: number) => void;
  onMention: (mention: AboutMention) => void;
}) {
  const about = record.about;
  const hasAbout = about != null && about.length > 0;
  const image = record.imageUrl || record.thumbUrl;
  const artists = record.type === "release" ? mainArtists(record) : [];
  const released = formatReleased(record.released, record.year);
  const otherVersions = record.editions.filter((edition) => edition.id !== record.editionId);
  const facts: { key: string; value: ReactNode; wide?: boolean }[] = [];
  if (record.realname) facts.push({ key: "Real name", value: record.realname });
  if (record.aliases.length > 0) {
    facts.push({
      key: plural("Alias", record.aliases.length),
      wide: true,
      value: <AliasList key={`${record.type}:${record.id}`} aliases={record.aliases} onPick={(id) => onOpen("artist", id)} />,
    });
  }
  if (record.parent) {
    const parent = record.parent;
    facts.push({
      key: "Parent",
      value:
        parent.id > 0 ? (
          <button type="button" className="text-button" onClick={() => onOpen("label", parent.id)}>
            {parent.name}
          </button>
        ) : (
          parent.name
        ),
    });
  }
  if (artists.length > 0) {
    facts.push({
      key: plural("Artist", artists.length),
      value: (
        <FactNames
          items={artists.map((artist, index) => ({
            key: `${artist.id}-${index}`,
            id: artist.id,
            label: artist.anv || artist.name,
          }))}
          onPick={(id) => onOpen("artist", id)}
        />
      ),
    });
  }
  if (record.labels.length > 0) {
    facts.push({
      key: plural("Label", record.labels.length),
      value: <FactNames items={labelItems(record.labels)} onPick={(id) => onOpen("label", id)} />,
    });
  }
  if (released) facts.push({ key: "Released", value: released });
  if (record.country) facts.push({ key: "Country", value: record.country });
  if (record.formatSummary.length > 0) {
    facts.push({ key: plural("Format", record.formatSummary.length), value: record.formatSummary.join(", ") });
  }
  if (record.genres.length > 0) facts.push({ key: plural("Genre", record.genres.length), value: record.genres.join(", ") });
  if (record.styles.length > 0) facts.push({ key: plural("Style", record.styles.length), value: record.styles.join(", ") });
  return (
    <article className="detail">
      <div className="detail-head">
        <EntityImage url={image} name={record.name} type={record.type} id={record.id} className={`detail-image ${record.type}`} large />
        <div className="detail-copy">
          <p className={`eyebrow ${record.type}`}>{record.type}</p>
          <h2>{record.name}</h2>
          {actions && actions.length > 0 && (
            <p className="detail-actions">
              {actions.map((action, index) => (
                <Fragment key={action.label}>
                  {index > 0 && " · "}
                  <button type="button" className="text-button" onClick={action.onClick}>
                    {action.label}
                  </button>
                </Fragment>
              ))}
            </p>
          )}
        </div>
        <div className="detail-tools">
          <DiscogsLink href={discogsHref(record.type, record.editionId ?? record.id)} />
          <EntityPlayButton
            className="entity-play"
            type={record.type}
            id={record.editionId ?? record.id}
            name={record.name}
            record={record}
            titled
          />
        </div>
      </div>
      {(facts.length > 0 || hasAbout || record.tracklist.length > 0) && (
        <div className="detail-body">
          {facts.length > 0 && (
            <ul className="facts">
              {facts.map((fact) => (
                <li key={fact.key} className={fact.wide ? "fact-wide" : undefined}>
                  <span className="fact-key">{fact.key}:</span>
                  {fact.wide ? <span className="fact-value">{fact.value}</span> : <> {fact.value}</>}
                </li>
              ))}
            </ul>
          )}
          {hasAbout && about && (
            <p className="blurb">
              <AboutView runs={about} onMention={onMention} />
            </p>
          )}
          {record.tracklist.length > 0 && <ReleaseTracks record={record} onOpen={onOpen} />}
        </div>
      )}
      {otherVersions.length > 0 && (
        <OtherVersions key={`versions:${record.editionId ?? record.id}`} editions={otherVersions} onOpen={onOpen} />
      )}
      <SiteLinks key={`${record.type}:${record.id}`} urls={record.urls} />
    </article>
  );
}

function OtherVersions({
  editions,
  onOpen,
}: {
  editions: ReleaseEdition[];
  onOpen: (type: EntityType, id: number) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <footer className="other-versions">
      <button type="button" className="text-button versions-toggle" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
        <span>{`${editions.length} other ${plural("version", editions.length)}`}</span>
        <svg className="versions-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {expanded &&
        editions.map((edition) => (
          <button key={edition.id} type="button" className="text-button edition-line" onClick={() => onOpen("release", edition.id)}>
            {editionLine(edition)}
          </button>
        ))}
    </footer>
  );
}

function SiteLinks({ urls }: { urls: string[] }) {
  const links = profileLinks(urls);
  const signature = links.map((link) => link.key).join("\0");
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState<number | null>(null);
  const measureRef = useRef<HTMLUListElement>(null);

  useLayoutEffect(() => {
    if (expanded) return;
    const root = measureRef.current;
    if (!root) return;
    const update = () => setLimit(siteLinkLimit(root));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(root);
    return () => observer.disconnect();
  }, [expanded, signature]);

  if (links.length === 0) return null;
  const shown = expanded || limit == null ? links : links.slice(0, limit);
  const hidden = links.length - shown.length;

  return (
    <div className="site-links">
      {!expanded && (
        <ul className="urls urls-measure" ref={measureRef} aria-hidden="true">
          {links.map((link) => (
            <li key={link.key} data-site="">
              <span>
                <SiteIcon id={link.icon} />
              </span>
            </li>
          ))}
          <li className="more-probe" data-more-probe="">
            & 99 more
          </li>
        </ul>
      )}
      <ul className="urls">
        {shown.map((link) => (
          <li key={link.key}>
            <a href={link.href} target="_blank" rel="noreferrer" title={linkTitle(link)} aria-label={linkTitle(link)}>
              <SiteIcon id={link.icon} />
            </a>
          </li>
        ))}
        {hidden > 0 && (
          <li>
            <button type="button" className="text-button" onClick={() => setExpanded(true)}>
              {`& ${hidden} more`}
            </button>
          </li>
        )}
        {expanded && limit != null && limit < links.length && (
          <li className="site-links-collapse">
            <button type="button" className="text-button" onClick={() => setExpanded(false)}>
              collapse
            </button>
          </li>
        )}
      </ul>
    </div>
  );
}

function linkTitle(link: ProfileLink): string {
  try {
    const url = new URL(link.href);
    const host = url.host.replace(/^www\./, "");
    const path = `${url.pathname}${url.search}${url.hash}`.replace(/\/$/, "");
    const shown = `${host}${path === "/" ? "" : path}`;
    if (shown === link.label || link.label === host) return shown;
    return `${link.label} — ${shown}`;
  } catch {
    return link.label;
  }
}

function siteLinkLimit(root: HTMLElement): number {
  if (root.clientWidth === 0) return Number.POSITIVE_INFINITY;
  const tokens = [...root.querySelectorAll<HTMLElement>("[data-site]")];
  const total = tokens.length;
  if (total === 0) return 0;
  const tops = lineTops(tokens);
  if (tops.length <= 2) return total;
  const line2 = tops[1];
  if (line2 == null) return total;
  const probe = root.querySelector<HTMLElement>("[data-more-probe]");
  if (!probe) return total;
  const right = root.getBoundingClientRect().right;
  const gap = Number.parseFloat(getComputedStyle(root).columnGap) || 0;
  let count = tokens.filter((token) => token.getBoundingClientRect().top <= line2 + 2).length;

  const fits = (n: number) => {
    const hidden = total - n;
    if (hidden <= 0) return true;
    const last = tokens[n - 1];
    if (!last) return false;
    const top = last.getBoundingClientRect().top;
    if (top > line2 + 2) return false;
    if (top < line2 - 2) return true;
    probe.textContent = `& ${hidden} more`;
    return last.getBoundingClientRect().right + gap + probe.offsetWidth <= right + 1;
  };

  while (count > 0 && !fits(count)) count -= 1;
  return Math.max(count, 1);
}

export function MissingDetail({ mention }: { mention: AboutMention }) {
  const placeholder = mention.entity === "master" ? "release" : mention.entity;
  return (
    <article className="detail">
      <div className="detail-head">
        <span className={`detail-image placeholder large ${placeholder}`}>{mention.name.slice(0, 1)}</span>
        <div className="detail-copy">
          <p className={`eyebrow ${placeholder}`}>{mention.entity === "master" ? "master release" : mention.entity}</p>
          <h2>{mention.name}</h2>
        </div>
        <div className="detail-tools">
          <DiscogsLink href={discogsMentionUrl(mention)} />
        </div>
      </div>
      <p className="blurb">{missingCopy(mention.entity)}</p>
    </article>
  );
}

function missingCopy(entity: AboutMention["entity"]): string {
  if (entity === "master") return "This master release isn't in the catalog.";
  return `This ${entity} isn't in the catalog.`;
}

function AboutView({ runs, onMention }: { runs: AboutRun[]; onMention: (mention: AboutMention) => void }) {
  return runs.map((run, index) => <AboutPiece key={index} run={run} onMention={onMention} />);
}

function AboutPiece({ run, onMention }: { run: AboutRun; onMention: (mention: AboutMention) => void }) {
  if (run.kind === "text") return run.text;
  if (run.kind === "url") {
    return (
      <a className="text-button" href={run.href} target="_blank" rel="noreferrer">
        {run.text}
      </a>
    );
  }
  if (run.kind === "mention") {
    return (
      <button type="button" className="text-button" onClick={() => onMention(run)}>
        {run.name}
      </button>
    );
  }
  const children = <AboutView runs={run.children} onMention={onMention} />;
  if (run.mark === "bold") return <strong>{children}</strong>;
  if (run.mark === "italic") return <em>{children}</em>;
  if (run.mark === "underline") return <u>{children}</u>;
  return <s>{children}</s>;
}

function DiscogsLink({ href }: { href: string }) {
  return (
    <a className="discogs-link" href={href} target="_blank" rel="noreferrer" aria-label="Open on Discogs" title="Open on Discogs">
      <SiteIcon id="discogs" />
    </a>
  );
}
