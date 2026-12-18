import { ExternalLink } from "lucide-react";
import { relativeTime } from "@/lib/format";
import type { CatalogueDetail, CatalogueTitleSource } from "@/lib/types";
import { cn } from "@/lib/utils";
import { EmptyState } from "@/components/page";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PROVIDERS, SOURCE_LABEL } from "./shared";

type Field = Exclude<keyof CatalogueTitleSource, "provider" | "externalId" | "fetchedAt">;

/** The fields each source can have, as the table lists them. */
const ROWS: { field: Field; label: string; show?: (v: unknown) => string }[] = [
  { field: "title", label: "Title" },
  { field: "originalTitle", label: "Original title" },
  { field: "overview", label: "Overview" },
  { field: "tagline", label: "Tagline" },
  { field: "releaseDate", label: "Released / first aired" },
  { field: "lastAirDate", label: "Last aired" },
  { field: "status", label: "Status" },
  { field: "runtimeMin", label: "Runtime", show: (v) => `${v} min` },
  { field: "originalLanguage", label: "Original language" },
  { field: "voteAverage", label: "Rating", show: (v) => (v as number).toFixed(1) },
  { field: "voteCount", label: "Votes", show: (v) => (v as number).toLocaleString() },
  { field: "popularity", label: "Popularity", show: (v) => (v as number).toFixed(1) },
  { field: "isAnime", label: "Anime", show: (v) => (v ? "Yes" : "No") },
  { field: "adult", label: "Adult", show: (v) => (v ? "Yes" : "No") },
];

/** Where the provider's id for the title goes on its site. */
const siteOf = (s: CatalogueTitleSource, kind: "movie" | "show") =>
  s.provider === "tmdb" ? PROVIDERS[kind === "movie" ? "tmdb_movie" : "tmdb_show"] : s.provider === "manual" ? undefined : PROVIDERS[s.provider];

/**
 * Each site's details of a title side by side, and what the backoffice set: the title
 * shows, for each field, the first that has it (marked).
 */
export function SourcesTab({ detail }: { detail: CatalogueDetail }) {
  const sources = detail.sources;
  if (!sources.length) return <EmptyState title="No details from anywhere yet" description="Link it to TMDB, AniList or Kitsu, or set its details on the Details tab." />;
  // The first source that has a field is the one shown (the backoffice's, then TMDB's, AniList's, Kitsu's).
  const winner = (field: Field) => sources.find((s) => s[field] !== null)?.provider;
  const genresOf = (provider: string) => detail.genreSources.filter((g) => g.provider === provider);
  const genreWinner = sources.find((s) => genresOf(s.provider).length)?.provider;
  return (
    <Card className="gap-0 pb-0">
      <CardHeader className="pb-4">
        <CardTitle>Sources</CardTitle>
        <CardDescription>
          What each site has of it, as it came, and what's set here. Each field shows the first that has it, marked: what's set here, then TMDB's, AniList's and Kitsu's. Seasons and
          episodes are merged the same way, but an anime's episodes air when AniList says.
        </CardDescription>
      </CardHeader>
      <CardContent className="overflow-x-auto px-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-44 pl-4">Field</TableHead>
              {sources.map((s) => {
                const site = siteOf(s, detail.title.kind);
                const url = s.externalId ? site?.url?.(s.externalId) : undefined;
                return (
                  <TableHead key={s.provider} className="min-w-56 align-bottom">
                    <div className="flex flex-col gap-0.5 py-1">
                      <span className="text-foreground font-medium">{s.provider === "manual" ? "Set here" : SOURCE_LABEL[s.provider]}</span>
                      <span className="text-muted-foreground text-xs font-normal">
                        {url ? (
                          <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono underline-offset-2 hover:underline">
                            {s.externalId} <ExternalLink className="size-3" />
                          </a>
                        ) : null}
                        {url ? " · " : ""}
                        {s.provider === "manual" ? "changed" : "fetched"} {relativeTime(s.fetchedAt)}
                      </span>
                    </div>
                  </TableHead>
                );
              })}
            </TableRow>
          </TableHeader>
          <TableBody>
            {ROWS.map(({ field, label, show }) => {
              const shown = winner(field);
              return (
                <TableRow key={field}>
                  <TableCell className="text-muted-foreground pl-4 align-top text-sm">{label}</TableCell>
                  {sources.map((s) => {
                    const v = s[field];
                    return (
                      <TableCell key={s.provider} className={cn("max-w-80 align-top text-sm whitespace-normal", s.provider === shown && "bg-primary/5 font-medium")}>
                        {v === null ? <span className="text-muted-foreground">—</span> : <span className={cn(field === "overview" && "line-clamp-4")}>{show ? show(v) : String(v)}</span>}
                      </TableCell>
                    );
                  })}
                </TableRow>
              );
            })}
            <TableRow>
              <TableCell className="text-muted-foreground pl-4 align-top text-sm">Genres</TableCell>
              {sources.map((s) => {
                const list = genresOf(s.provider);
                return (
                  <TableCell key={s.provider} className={cn("max-w-80 align-top text-sm whitespace-normal", s.provider === genreWinner && "bg-primary/5 font-medium")}>
                    {list.length ? list.map((g) => g.name).join(", ") : <span className="text-muted-foreground">—</span>}
                  </TableCell>
                );
              })}
            </TableRow>
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
