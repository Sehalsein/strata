import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, LoaderCircle, Plus, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { queryKeys, useApiMutation } from "@/lib/query";
import type { CatalogueDetail, CatalogueEpisode, CatalogueSeason } from "@/lib/types";
import { cn } from "@/lib/utils";
import { EmptyState, ErrorAlert } from "@/components/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/** A show's seasons and episodes: TMDB's to read, or the backoffice's to change. */
export function SeasonsTab({ detail }: { detail: CatalogueDetail }) {
  const id = detail.title.id;
  const editable = detail.title.dataSource !== "tmdb";
  const [number, setNumber] = useState("");
  const [name, setName] = useState("");
  const [count, setCount] = useState("12");

  const add = useApiMutation(
    () =>
      api.catalogue.addSeason(id, {
        seasonNumber: number === "" ? undefined : Number(number),
        name: name.trim() || null,
        episodes: count === "" ? undefined : Number(count),
      }),
    {
      success: "Season added",
      onSuccess: () => {
        setNumber("");
        setName("");
      },
      invalidate: [queryKeys.catalogueTitle(id)],
    },
  );

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Seasons</CardTitle>
          <CardDescription>
            {editable
              ? detail.title.dataSource === "anilist"
                ? "From AniList, which has one season per entry: a refresh adds episodes it lists and keeps your names. Link other AniList entries to a TMDB show's seasons on the Links tab instead of making them here."
                : "Kept by hand. Add the seasons and episodes the apps should list."
              : "From TMDB: a refresh brings them in again, so they're changed there. An anime season that AniList lists on its own is linked on the Links tab."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          {detail.seasons.length === 0 ? (
            <EmptyState title="No seasons yet" description={editable ? "Add the first one below." : "TMDB lists none for it."} />
          ) : (
            detail.seasons.map((s) => <SeasonRow key={s.id} titleId={id} season={s} editable={editable} />)
          )}
        </CardContent>
      </Card>

      {editable && (
        <Card>
          <CardHeader>
            <CardTitle>Add a season</CardTitle>
          </CardHeader>
          <CardContent>
            <form
              className="grid items-end gap-3 sm:grid-cols-[7rem_1fr_8rem_auto]"
              onSubmit={(e) => {
                e.preventDefault();
                add.mutate();
              }}
            >
              <label className="flex flex-col gap-1.5 text-sm">
                Number
                <Input inputMode="numeric" placeholder="Next" value={number} onChange={(e) => setNumber(e.target.value.replace(/\D/g, ""))} className="font-mono" />
              </label>
              <label className="flex flex-col gap-1.5 text-sm">
                Name
                <Input placeholder={`Season ${number || (Math.max(0, ...detail.seasons.map((s) => s.seasonNumber)) + 1)}`} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
              </label>
              <label className="flex flex-col gap-1.5 text-sm">
                Episodes
                <Input inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value.replace(/\D/g, ""))} className="font-mono" />
              </label>
              <Button type="submit" disabled={add.isPending}>
                {add.isPending ? <LoaderCircle className="animate-spin" /> : <Plus />} Add season
              </Button>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function SeasonRow({ titleId, season, editable }: { titleId: string; season: CatalogueSeason; editable: boolean }) {
  const [open, setOpen] = useState(false);
  const remove = useApiMutation(() => api.catalogue.removeSeason(season.id), { success: `${season.name ?? `Season ${season.seasonNumber}`} deleted`, invalidate: [queryKeys.catalogueTitle(titleId)] });
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-md border">
      <div className="flex items-center gap-2 p-2">
        <CollapsibleTrigger asChild>
          <button type="button" className="hover:bg-accent flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1 text-left">
            <ChevronRight className={cn("size-4 shrink-0 transition-transform", open && "rotate-90")} />
            <span className="w-10 shrink-0 font-mono text-xs">S{season.seasonNumber}</span>
            <span className="truncate font-medium">{season.name ?? `Season ${season.seasonNumber}`}</span>
            <span className="text-muted-foreground ml-auto shrink-0 text-xs">
              {season.episodes} episode{season.episodes === 1 ? "" : "s"}
              {season.airDate && ` · ${season.airDate.slice(0, 4)}`}
            </span>
          </button>
        </CollapsibleTrigger>
        {editable && (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Delete season ${season.seasonNumber}`}
            disabled={remove.isPending}
            onClick={() => {
              if (confirm(`Delete ${season.name ?? `season ${season.seasonNumber}`} and its ${season.episodes} episodes?`)) remove.mutate();
            }}
          >
            <Trash2 />
          </Button>
        )}
      </div>
      <CollapsibleContent>{open && <Episodes titleId={titleId} season={season} editable={editable} />}</CollapsibleContent>
    </Collapsible>
  );
}

function Episodes({ titleId, season, editable }: { titleId: string; season: CatalogueSeason; editable: boolean }) {
  const episodes = useQuery({ queryKey: queryKeys.catalogueEpisodes(season.id), queryFn: () => api.catalogue.episodes(season.id) });
  const [more, setMore] = useState("1");
  const add = useApiMutation(() => api.catalogue.addEpisodes(season.id, Number(more)), {
    success: (_, __) => `Added ${more} episode${more === "1" ? "" : "s"}`,
    invalidate: [queryKeys.catalogueEpisodes(season.id), queryKeys.catalogueTitle(titleId)],
  });

  if (episodes.isPending) return <Skeleton className="m-2 h-24" />;
  if (episodes.error) return <ErrorAlert error={episodes.error} className="m-2" onRetry={() => void episodes.refetch()} />;
  const items = episodes.data.items;
  return (
    <div className="border-t">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-20 pl-4">No.</TableHead>
            <TableHead>Name</TableHead>
            <TableHead className="w-40">Aired</TableHead>
            <TableHead className="w-24">Minutes</TableHead>
            {editable && <TableHead className="w-28 pr-4" />}
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((e) => (editable ? <EpisodeEditRow key={`${e.id}:${e.episodeNumber}:${e.name}:${e.airDate}:${e.runtimeMin}`} titleId={titleId} episode={e} /> : <EpisodeRow key={e.id} episode={e} />))}
          {items.length === 0 && (
            <TableRow>
              <TableCell colSpan={5} className="text-muted-foreground py-6 text-center text-sm">
                No episodes
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
      {editable && (
        <form
          className="flex items-center gap-2 border-t p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (Number(more) > 0) add.mutate();
          }}
        >
          <Input aria-label="How many episodes" inputMode="numeric" value={more} onChange={(e) => setMore(e.target.value.replace(/\D/g, "").slice(0, 4))} className="w-20 font-mono" />
          <Button type="submit" size="sm" variant="outline" disabled={add.isPending}>
            {add.isPending ? <LoaderCircle className="animate-spin" /> : <Plus />} Add episodes
          </Button>
          <span className="text-muted-foreground text-xs">Numbered on from the last.</span>
        </form>
      )}
    </div>
  );
}

function EpisodeRow({ episode: e }: { episode: CatalogueEpisode }) {
  return (
    <TableRow>
      <TableCell className="pl-4 font-mono text-xs">
        E{e.episodeNumber}
        {e.absoluteNumber !== null && <span className="text-muted-foreground"> ({e.absoluteNumber})</span>}
      </TableCell>
      <TableCell className="max-w-[24rem] truncate">{e.name ?? <span className="text-muted-foreground">—</span>}</TableCell>
      <TableCell className="text-sm">{e.airDate ?? "—"}</TableCell>
      <TableCell className="font-mono text-xs">{e.runtimeMin ?? "—"}</TableCell>
    </TableRow>
  );
}

function EpisodeEditRow({ titleId, episode: e }: { titleId: string; episode: CatalogueEpisode }) {
  const initial = { number: String(e.episodeNumber), name: e.name ?? "", airDate: e.airDate ?? "", runtime: e.runtimeMin === null ? "" : String(e.runtimeMin) };
  const [draft, setDraft] = useState(initial);
  const dirty = (Object.keys(initial) as (keyof typeof initial)[]).some((k) => draft[k] !== initial[k]);
  const keys = [queryKeys.catalogueEpisodes(e.seasonId), queryKeys.catalogueTitle(titleId)];
  const save = useApiMutation(
    () =>
      api.catalogue.updateEpisode(e.id, {
        episodeNumber: Number(draft.number),
        name: draft.name.trim() || null,
        airDate: draft.airDate || null,
        runtimeMin: draft.runtime === "" ? null : Number(draft.runtime),
      }),
    { success: "Episode saved", invalidate: keys },
  );
  const remove = useApiMutation(() => api.catalogue.removeEpisode(e.id), { success: `Episode ${e.episodeNumber} deleted`, invalidate: keys });
  return (
    <TableRow>
      <TableCell className="pl-4">
        <Input aria-label="Episode number" inputMode="numeric" value={draft.number} onChange={(ev) => setDraft({ ...draft, number: ev.target.value.replace(/\D/g, "") })} className="h-8 w-16 font-mono text-xs" />
      </TableCell>
      <TableCell>
        <Input aria-label="Episode name" placeholder={`Episode ${e.episodeNumber}`} value={draft.name} onChange={(ev) => setDraft({ ...draft, name: ev.target.value })} className="h-8" maxLength={500} />
      </TableCell>
      <TableCell>
        <Input aria-label="Aired" type="date" value={draft.airDate} onChange={(ev) => setDraft({ ...draft, airDate: ev.target.value })} className="h-8 text-xs" />
      </TableCell>
      <TableCell>
        <Input aria-label="Minutes" inputMode="numeric" value={draft.runtime} onChange={(ev) => setDraft({ ...draft, runtime: ev.target.value.replace(/\D/g, "") })} className="h-8 w-16 font-mono text-xs" />
      </TableCell>
      <TableCell className="pr-4">
        <div className="flex justify-end gap-1">
          {dirty && (
            <Button size="sm" variant="outline" disabled={save.isPending || draft.number === ""} onClick={() => save.mutate()}>
              {save.isPending ? <LoaderCircle className="animate-spin" /> : "Save"}
            </Button>
          )}
          {e.tmdbId !== null && (
            <Badge variant="outline" className="font-mono text-[0.6rem]" title="TMDB's episode">
              TMDB
            </Badge>
          )}
          <Button size="icon-sm" variant="ghost" aria-label={`Delete episode ${e.episodeNumber}`} disabled={remove.isPending} onClick={() => remove.mutate()}>
            <Trash2 />
          </Button>
        </div>
      </TableCell>
    </TableRow>
  );
}
