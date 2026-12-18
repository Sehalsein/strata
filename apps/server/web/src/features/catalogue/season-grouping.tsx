import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { LoaderCircle, RotateCcw, Scissors } from "lucide-react";
import { api } from "@/lib/api";
import { queryKeys, useApiMutation } from "@/lib/query";
import type {
  SeasonGrouping,
  SeasonGroupingMode,
  SeasonPart,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { ErrorAlert } from "@/components/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";

/** Where TMDB's seasons are cut, and which of them carry on the season before. */
interface Cuts {
  /** For each TMDB season, the episodes a new season of ours starts at (after its first). */
  at: Record<number, number[]>;
  /** TMDB seasons whose episode 1 carries on the season before instead of starting one. */
  joined: number[];
}

/** One colour per season of ours, in turn. */
const COLOURS = [
  "bg-sky-600 text-white",
  "bg-violet-600 text-white",
  "bg-amber-500 text-black",
  "bg-emerald-600 text-white",
  "bg-rose-600 text-white",
  "bg-cyan-500 text-black",
  "bg-fuchsia-600 text-white",
  "bg-lime-500 text-black",
];
const colourOf = (season: number) => COLOURS[(season - 1) % COLOURS.length]!;

/** The cuts a grouping's parts make. */
function cutsOf(parts: SeasonPart[]): Cuts {
  const at: Record<number, number[]> = {};
  const joined: number[] = [];
  for (const p of parts) {
    if (p.from > 1) (at[p.tmdbSeason] ??= []).push(p.from);
    else if (p.offset > 0) joined.push(p.tmdbSeason);
  }
  for (const list of Object.values(at)) list.sort((a, b) => a - b);
  return { at, joined };
}

/**
 * The parts cuts make, our seasons numbered 1, 2, 3… in TMDB's order: a stretch starts the
 * next season, or (a TMDB season's first, when joined) carries on the one before.
 */
function partsOf(
  tmdbSeasons: SeasonGrouping["tmdbSeasons"],
  cuts: Cuts,
): SeasonPart[] {
  const parts: SeasonPart[] = [];
  let season = 0;
  let sofar = 0;
  for (const { season: tmdbSeason, episodes } of tmdbSeasons) {
    const starts = [
      1,
      ...(cuts.at[tmdbSeason] ?? []).filter(
        (e) => e > 1 && e <= Math.max(episodes, 1),
      ),
    ];
    for (const [i, from] of starts.entries()) {
      const length = Math.max(0, (starts[i + 1] ?? episodes + 1) - from);
      if (i === 0 && season > 0 && cuts.joined.includes(tmdbSeason)) {
        parts.push({ tmdbSeason, from, season, offset: sofar });
        sofar += length;
      } else {
        season += 1;
        parts.push({ tmdbSeason, from, season, offset: 0 });
        sofar = length;
      }
    }
  }
  return parts;
}

/** The same cuts, however they were made. */
const cutsKey = (cuts: Cuts) =>
  JSON.stringify([
    Object.entries(cuts.at)
      .filter(([, list]) => list.length)
      .map(([n, list]) => [Number(n), [...list].sort((a, b) => a - b)])
      .sort((a, b) => (a[0] as number) - (b[0] as number)),
    [...cuts.joined].sort((a, b) => a - b),
  ]);

const key = (parts: SeasonPart[]) =>
  [...parts]
    .sort((a, b) => a.tmdbSeason - b.tmdbSeason || a.from - b.from)
    .map((p) => `${p.tmdbSeason}:${p.from}:${p.season}:${p.offset}`)
    .join(" ");

/** Each of our seasons as the stretches of TMDB's it's made of, for the preview. */
function preview(
  tmdbSeasons: SeasonGrouping["tmdbSeasons"],
  parts: SeasonPart[],
) {
  const count = new Map(tmdbSeasons.map((s) => [s.season, s.episodes]));
  const ours = new Map<number, { stretches: string[]; episodes: number }>();
  for (const p of parts) {
    const next = parts.find(
      (q) => q.tmdbSeason === p.tmdbSeason && q.from > p.from,
    );
    const last = next ? next.from - 1 : (count.get(p.tmdbSeason) ?? 0);
    const length = Math.max(0, last - p.from + 1);
    const season = ours.get(p.season) ?? { stretches: [], episodes: 0 };
    season.stretches.push(
      length
        ? `TMDB S${p.tmdbSeason} E${p.from}–${last}`
        : `TMDB S${p.tmdbSeason} from E${p.from} (none yet)`,
    );
    season.episodes = Math.max(season.episodes, p.offset + length);
    ours.set(p.season, season);
  }
  return [...ours].sort((a, b) => a[0] - b[0]);
}

/**
 * How a TMDB show's seasons are grouped here. TMDB often keeps an anime's later seasons in
 * its first (Frieren's three are TMDB's season 1), or splits one in two: click an episode
 * to start a new season there, tick a TMDB season to carry on the one before. Each stretch
 * is kept as a TMDB season link, so refreshes fetch it from the right season of TMDB's.
 */
export function SeasonGroupingCard({ titleId }: { titleId: string }) {
  const query = useQuery({
    queryKey: queryKeys.catalogueGrouping(titleId),
    queryFn: () => api.catalogue.seasonGrouping(titleId),
  });
  const grouping = query.data?.grouping;
  if (query.isPending) return <Skeleton className="h-48 w-full" />;
  if (query.isError)
    return <ErrorAlert error={query.error} onRetry={() => query.refetch()} />;
  if (!grouping) return null;
  return (
    <Editor
      key={`${grouping.mode}:${key(grouping.parts)}:${grouping.tmdbSeasons.map((s) => s.episodes).join(",")}`}
      titleId={titleId}
      grouping={grouping}
    />
  );
}

function Editor({
  titleId,
  grouping,
}: {
  titleId: string;
  grouping: SeasonGrouping;
}) {
  const [mode, setMode] = useState<SeasonGroupingMode>(grouping.mode);
  const [cuts, setCuts] = useState<Cuts>(() => cutsOf(grouping.parts));
  const none = cutsKey({ at: {}, joined: [] });
  const released = grouping.released
    ? cutsKey(cutsOf(grouping.released))
    : null;
  const changed =
    mode !== grouping.mode || cutsKey(cuts) !== cutsKey(cutsOf(grouping.parts));
  // Unchanged, the seasons as they are (numbered as the server numbered them); else as they'd be, numbered 1, 2, 3…
  const parts = useMemo(
    () => (changed ? partsOf(grouping.tmdbSeasons, cuts) : grouping.parts),
    [changed, grouping, cuts],
  );

  // Editing by hand makes it a grouping of its own, unless it comes out as a preset does.
  const edit = (next: Cuts) => {
    setCuts(next);
    const k = cutsKey(next);
    setMode(
      released && k === released
        ? "auto"
        : k === none
          ? released
            ? "tmdb"
            : "auto"
          : "manual",
    );
  };
  const toggleCut = (tmdbSeason: number, episode: number) => {
    const list = cuts.at[tmdbSeason] ?? [];
    edit({
      ...cuts,
      at: {
        ...cuts.at,
        [tmdbSeason]: list.includes(episode)
          ? list.filter((e) => e !== episode)
          : [...list, episode].sort((a, b) => a - b),
      },
    });
  };
  const toggleJoin = (tmdbSeason: number) =>
    edit({
      ...cuts,
      joined: cuts.joined.includes(tmdbSeason)
        ? cuts.joined.filter((n) => n !== tmdbSeason)
        : [...cuts.joined, tmdbSeason],
    });
  const preset = (to: SeasonGroupingMode) => {
    setMode(to);
    if (to === "auto") setCuts(cutsOf(grouping.released ?? []));
    if (to === "tmdb") setCuts({ at: {}, joined: [] });
  };

  const save = useApiMutation(
    () =>
      api.catalogue.setSeasonGrouping(
        titleId,
        mode === "manual" ? { mode, parts } : { mode },
      ),
    {
      success: "Seasons regrouped: episodes, library files and links moved",
      onSuccess: (data) => {
        if (data.failed.length)
          toast.warning(
            `Grouped, but refreshing from ${data.failed.map((f) => f.link).join(", ")} failed: names and counts come with the next refresh.`,
          );
      },
      invalidate: [
        queryKeys.catalogueTitle(titleId),
        queryKeys.catalogueGrouping(titleId),
        ["admin", "catalogue", "episodes"],
      ],
    },
  );

  const seasonAt = (tmdbSeason: number, episode: number) => {
    let at: SeasonPart | undefined;
    for (const p of parts)
      if (p.tmdbSeason === tmdbSeason && p.from <= episode) at = p;
    return at
      ? {
          season: at.season,
          episode: episode - at.from + 1 + at.offset,
          starts: at.from === episode,
        }
      : null;
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          Season grouping
          <Badge variant="secondary">
            {mode === "auto"
              ? grouping.released
                ? "As released"
                : "As TMDB has them"
              : mode === "tmdb"
                ? "As TMDB has them"
                : "Set here"}
          </Badge>
        </CardTitle>
        <CardDescription>
          How TMDB's episodes are split into this show's seasons. Click an
          episode to start a new season there (click it again to undo); tick a
          TMDB season to carry on the season before it. Saving moves episodes,
          what's been watched and library files at once. Each stretch is kept as
          a TMDB season link, so refreshes always fetch it from the right season
          on TMDB.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Presets">
          {grouping.released && (
            <Button
              size="sm"
              variant={mode === "auto" ? "default" : "outline"}
              onClick={() => preset("auto")}
            >
              As released (anime id list)
            </Button>
          )}
          <Button
            size="sm"
            variant={
              mode === "tmdb" || (mode === "auto" && !grouping.released)
                ? "default"
                : "outline"
            }
            onClick={() => preset(grouping.released ? "tmdb" : "auto")}
          >
            As TMDB has them
          </Button>
          <Button
            size="sm"
            variant={mode === "manual" ? "default" : "outline"}
            onClick={() => setMode("manual")}
          >
            <Scissors /> Custom
          </Button>
        </div>

        {grouping.tmdbSeasons.length === 0 && (
          <p className="text-muted-foreground text-sm">
            The catalogue doesn't know TMDB's seasons of this show yet: refresh
            it first.
          </p>
        )}

        {grouping.tmdbSeasons.map(({ season: tmdbSeason, episodes }, i) => (
          <div key={tmdbSeason} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="font-medium">
                TMDB season {tmdbSeason}{" "}
                <span className="text-muted-foreground font-normal">
                  · {episodes} episode{episodes === 1 ? "" : "s"}
                </span>
              </span>
              {i > 0 && (
                <label className="text-muted-foreground flex items-center gap-2">
                  <Checkbox
                    checked={cuts.joined.includes(tmdbSeason)}
                    onCheckedChange={() => toggleJoin(tmdbSeason)}
                  />
                  Carries on the season before
                </label>
              )}
            </div>
            {episodes === 0 ? (
              <p className="text-muted-foreground text-xs">
                No episodes known yet.
              </p>
            ) : (
              <div className="flex flex-wrap gap-1">
                {Array.from({ length: episodes }, (_, n) => n + 1).map((e) => {
                  const at = seasonAt(tmdbSeason, e);
                  const cut = (cuts.at[tmdbSeason] ?? []).includes(e);
                  return (
                    <button
                      key={e}
                      type="button"
                      disabled={e === 1}
                      onClick={() => toggleCut(tmdbSeason, e)}
                      title={
                        at
                          ? `TMDB S${tmdbSeason} E${e} is Season ${at.season}, episode ${at.episode}.${e === 1 ? "" : cut ? " Click to join it to the season before." : " Click to start a new season here."}`
                          : undefined
                      }
                      className={cn(
                        "relative h-7 min-w-8 rounded px-1 font-mono text-[0.7rem] tabular-nums transition-[opacity,box-shadow] hover:opacity-80 disabled:cursor-default disabled:hover:opacity-100",
                        at ? colourOf(at.season) : "bg-muted",
                        at?.starts && "ring-foreground ring-2 ring-offset-1",
                      )}
                    >
                      {e}
                      {at?.starts && (
                        <span className="bg-background text-foreground absolute -top-2 -left-1 rounded px-0.5 text-[0.55rem] leading-tight font-semibold shadow-sm">
                          S{at.season}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ))}

        <div className="rounded-md border">
          <div className="text-muted-foreground border-b px-3 py-2 text-xs font-medium tracking-wide uppercase">
            {changed ? "After saving" : "Now"}
          </div>
          <ul className="divide-y text-sm">
            {preview(grouping.tmdbSeasons, parts).map(([season, s]) => (
              <li
                key={season}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
              >
                <span
                  className={cn(
                    "inline-block size-3 rounded-sm",
                    colourOf(season),
                  )}
                />
                <span className="w-20 font-medium">Season {season}</span>
                <span className="text-muted-foreground">
                  {s.stretches.join(" + ")}
                </span>
                <span className="ml-auto tabular-nums">
                  {s.episodes} episode{s.episodes === 1 ? "" : "s"}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={!changed || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending && <LoaderCircle className="animate-spin" />} Save
            grouping
          </Button>
          <Button
            variant="ghost"
            disabled={!changed || save.isPending}
            onClick={() => {
              setMode(grouping.mode);
              setCuts(cutsOf(grouping.parts));
            }}
          >
            <RotateCcw /> Undo changes
          </Button>
          <span className="text-muted-foreground text-xs">
            Specials stay as they are.
          </span>
        </div>
      </CardContent>
    </Card>
  );
}
