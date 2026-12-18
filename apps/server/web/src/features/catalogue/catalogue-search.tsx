import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Clapperboard, Plus, Search, X } from "lucide-react";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/query";
import { Link } from "@/lib/router";
import type { CatalogueKind, CatalogueSource } from "@/lib/types";
import { cn } from "@/lib/utils";
import { EmptyState, ErrorAlert, Page, PageHeader } from "@/components/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { AddTitleDialog } from "./add-title-dialog";
import { KIND_LABEL, SourceBadge, titleHref, yearOf } from "./shared";

const PER_PAGE = 40;

interface SearchState {
  q: string;
  source: CatalogueSource | "all";
  kind: CatalogueKind | "all";
  page: number;
}

function readState(search: string): SearchState {
  const p = new URLSearchParams(search);
  const source = p.get("source");
  const kind = p.get("kind");
  return {
    q: p.get("q") ?? "",
    source: source === "tmdb" || source === "anilist" || source === "kitsu" || source === "manual" ? source : "all",
    kind: kind === "movie" || kind === "show" ? kind : "all",
    page: Math.max(0, Number(p.get("page")) || 0),
  };
}

function writeState(s: SearchState) {
  const p = new URLSearchParams();
  if (s.q) p.set("q", s.q);
  if (s.source !== "all") p.set("source", s.source);
  if (s.kind !== "all") p.set("kind", s.kind);
  if (s.page) p.set("page", String(s.page));
  const str = p.toString();
  return `${location.pathname}${str ? `?${str}` : ""}`;
}

export function CatalogueSearch() {
  const [state, setState] = useState<SearchState>(() => readState(location.search));
  const [query, setQuery] = useState(state.q);
  const [adding, setAdding] = useState(false);
  const update = (patch: Partial<SearchState>) => setState((s) => ({ ...s, page: 0, ...patch }));

  useEffect(() => {
    const url = writeState(state);
    history.replaceState(null, "", url);
    // The title page's way back returns to this search.
    sessionStorage.setItem("catalogue:search", url.slice(location.pathname.length));
  }, [state]);

  const params = { q: state.q || undefined, source: state.source === "all" ? undefined : state.source, kind: state.kind === "all" ? undefined : state.kind, page: state.page };
  const titles = useQuery({ queryKey: queryKeys.catalogueSearch(params), queryFn: () => api.catalogue.search(params), placeholderData: keepPreviousData });
  const items = titles.data?.items ?? [];
  const total = titles.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const filtered = !!state.q || state.source !== "all" || state.kind !== "all";

  return (
    <Page>
      <PageHeader
        title="Catalogue"
        description="Every title this server keeps. Find one to change its details, seasons, links or artwork, or add one TMDB doesn't have."
        actions={
          <Button onClick={() => setAdding(true)}>
            <Plus /> Add title
          </Button>
        }
      />

      <Card className="gap-4 py-4">
        <CardContent className="flex flex-col gap-3 px-4">
          <form
            role="search"
            className="flex flex-col gap-2 md:flex-row"
            onSubmit={(e) => {
              e.preventDefault();
              update({ q: query.trim() });
            }}
          >
            <div className="relative flex-1">
              <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
              <Input aria-label="Search the catalogue" type="search" placeholder="Title, or an id: tt0903747, tmdb:1396, anilist:154587…" maxLength={200} value={query} onChange={(e) => setQuery(e.target.value)} className="pl-9" />
            </div>
            <Select value={state.source} onValueChange={(v) => update({ source: v as SearchState["source"] })}>
              <SelectTrigger aria-label="Source" className="md:w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All sources</SelectItem>
                <SelectItem value="tmdb">TMDB</SelectItem>
                <SelectItem value="anilist">AniList</SelectItem>
                <SelectItem value="kitsu">Kitsu</SelectItem>
                <SelectItem value="manual">By hand</SelectItem>
              </SelectContent>
            </Select>
            <Select value={state.kind} onValueChange={(v) => update({ kind: v as SearchState["kind"] })}>
              <SelectTrigger aria-label="Type" className="md:w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All types</SelectItem>
                <SelectItem value="movie">Movies</SelectItem>
                <SelectItem value="show">Shows</SelectItem>
              </SelectContent>
            </Select>
            <Button type="submit" variant="secondary">
              Search
            </Button>
          </form>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-muted-foreground text-xs" role="status">
              {titles.isPending ? "Loading…" : `${total.toLocaleString()} title${total === 1 ? "" : "s"}${state.q ? ` matching “${state.q}”` : ""}`}
            </p>
            {filtered && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setQuery("");
                  setState({ q: "", source: "all", kind: "all", page: 0 });
                }}
              >
                <X /> Reset
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      <ErrorAlert error={titles.error} title="Couldn't load the catalogue" onRetry={() => void titles.refetch()} />

      {titles.isPending ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
          {Array.from({ length: 12 }, (_, i) => (
            <Skeleton key={i} className="aspect-[2/3]" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          icon={Clapperboard}
          title={filtered ? "No titles match" : "The catalogue is empty"}
          description={filtered ? "Try another spelling or an id, or bring the title in from TMDB or AniList." : "Titles arrive as people browse and search. Add one yourself to start."}
          action={
            <Button variant="outline" onClick={() => setAdding(true)}>
              <Plus /> Add title
            </Button>
          }
        />
      ) : (
        <div className={cn("grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6", titles.isFetching && "opacity-70 transition-opacity")} aria-busy={titles.isFetching}>
          {items.map((t) => (
            <Link key={t.id} href={titleHref(t.id)} className="group flex min-w-0 flex-col gap-2 rounded-md focus-visible:outline-2 focus-visible:outline-offset-4">
              <div className="bg-muted relative aspect-[2/3] overflow-hidden rounded-md border">
                {t.posterUrl ? (
                  <img src={t.posterUrl} alt="" loading="lazy" className="size-full object-cover transition-transform group-hover:scale-[1.03]" />
                ) : (
                  <div className="text-muted-foreground flex size-full items-center justify-center p-3 text-center text-sm">{t.title}</div>
                )}
                <div className="absolute top-1.5 left-1.5 flex flex-wrap gap-1">
                  {t.detailLevel === "stub" && (
                    <Badge variant="secondary" className="text-[0.65rem]" title="Only what a list or search gave: its details come in the first time someone opens it.">
                      Stub
                    </Badge>
                  )}
                  {t.editedAt && t.dataSource !== "manual" && (
                    <Badge variant="accent" className="text-[0.65rem]">
                      Edited
                    </Badge>
                  )}
                </div>
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium group-hover:underline" title={t.title}>
                  {t.title}
                </p>
                <div className="text-muted-foreground flex items-center gap-1.5 text-xs">
                  <span>{[yearOf(t.releaseDate) ?? "—", KIND_LABEL[t.kind], t.isAnime ? "Anime" : null].filter(Boolean).join(" · ")}</span>
                  <span className="ml-auto">
                    <SourceBadge source={t.dataSource} />
                  </span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}

      {total > PER_PAGE && (
        <div className="flex items-center justify-end gap-3">
          <span className="text-muted-foreground font-mono text-xs">
            Page {state.page + 1} of {pages}
          </span>
          <div className="flex gap-1">
            <Button variant="outline" size="icon-sm" aria-label="Previous page" disabled={state.page === 0} onClick={() => setState((s) => ({ ...s, page: s.page - 1 }))}>
              <ChevronLeft />
            </Button>
            <Button variant="outline" size="icon-sm" aria-label="Next page" disabled={state.page + 1 >= pages} onClick={() => setState((s) => ({ ...s, page: s.page + 1 }))}>
              <ChevronRight />
            </Button>
          </div>
        </div>
      )}

      <AddTitleDialog open={adding} onOpenChange={setAdding} />
    </Page>
  );
}
